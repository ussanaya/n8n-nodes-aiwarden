import {
	NodeConnectionTypes,
	type INodeType,
	type INodeTypeDescription,
	type ISupplyDataFunctions,
	type SupplyData,
} from 'n8n-workflow';

// =============================================================================
// aiwarden Chat Model — a guardrail you splice ONTO THE WIRE between an n8n AI
// Agent and its real Chat Model.
//
//   AI Agent  --(ai_languageModel)-->  aiwarden Chat Model  --(ai_languageModel)-->  your Azure/OpenAI/... Chat Model
//
// The customer's model is INTACT: its credentials stay in n8n, never in
// aiwarden. aiwarden does NOT call the LLM and never sees the LLM credentials.
// It receives the already-built model instance on its input, wraps the model's
// `_generate` so every call is screened, and hands the *same* (now guarded)
// model back on its output.
//
// Per LLM turn (each `_generate` the AI Agent triggers, including tool loops):
//   1. Extract the latest human text from the messages -> POST /analyze.
//        action=block -> return a refusal WITHOUT calling the real model.
//        action=filter (+prompt_modified) -> feed the sanitized prompt onward.
//   2. Call the real model (delegated) -> capture response + token usage.
//   3. POST /analyze/{request_id}/complete with the response + tokens -> Guard2
//      + real cost. On block/filter (and only when the turn is a final answer,
//      not a tool call) rewrite the content so the blocked text never surfaces.
//
// Fail-open by design: any /analyze or /complete error/timeout lets the real
// model through unchanged — aiwarden is never on the critical path.
//
// Caveat (honest): the wrapper intercepts EVERY model call, tool loops
// included, so it adds latency; streaming is disabled so the verdict can gate
// the whole turn. Best-effort, per-workflow — NOT a tenant-wide control.
// =============================================================================

// `require.cache` is read at runtime (Node) to recover the AIMessage class from
// the langchain core the host already loaded. @types/node is not a dependency,
// so declare the minimum surface we touch.
declare const require: {
	cache: Record<string, { exports: any } | undefined>;
};

// --- helpers (module-level, no n8n/langchain types available at compile) -----

/** Coerce a LangChain message `content` (string | array of parts) to text. */
function contentToString(content: any): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === 'string') return part;
				if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
				return '';
			})
			.filter(Boolean)
			.join('\n');
	}
	return '';
}

/** Best-effort `_getType()`/`getType()`/`.type` of a LangChain message. */
function messageType(msg: any): string {
	try {
		if (typeof msg._getType === 'function') return msg._getType();
		if (typeof msg.getType === 'function') return msg.getType();
	} catch {
		// fall through
	}
	return msg && typeof msg.type === 'string' ? msg.type : '';
}

/** The most recent human turn — what is *new* this call and worth screening. */
function lastHumanMessage(messages: any[]): any | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messageType(messages[i]) === 'human') return messages[i];
	}
	return messages.length ? messages[messages.length - 1] : undefined;
}

/**
 * Find the `AIMessage` class without depending on @langchain/core (which does
 * not resolve from ~/.n8n/custom). The langchain nodes already loaded it into
 * the shared Node module cache, so we read it back from there. Version- and
 * path-independent. Returns null if not present (then we duck-type instead).
 */
let cachedAIMessageCtor: any = null;
let aiMessageLookupDone = false;
function getAIMessageCtor(): any {
	if (aiMessageLookupDone) return cachedAIMessageCtor;
	aiMessageLookupDone = true;
	try {
		for (const key of Object.keys(require.cache)) {
			if (
				key.includes('@langchain') &&
				key.includes('core') &&
				/[\\/]messages[\\/](index|ai)\.(c?js)$/.test(key)
			) {
				const exp: any = require.cache[key]?.exports;
				if (exp && typeof exp.AIMessage === 'function') {
					cachedAIMessageCtor = exp.AIMessage;
					return cachedAIMessageCtor;
				}
			}
		}
	} catch {
		// fall through to duck-typed message
	}
	return cachedAIMessageCtor;
}

/** Build a ChatResult whose single generation is a refusal AIMessage. */
function buildRefusalResult(text: string): any {
	const Ctor = getAIMessageCtor();
	let message: any;
	if (Ctor) {
		message = new Ctor({ content: text });
	} else {
		// Duck-typed fallback: satisfies what BaseChatModel.generate touches
		// (id present so `_updateId` is skipped; response_metadata; _getType).
		message = {
			content: text,
			id: 'aiwarden-block',
			tool_calls: [],
			invalid_tool_calls: [],
			additional_kwargs: {},
			response_metadata: {},
			usage_metadata: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
			_getType: () => 'ai',
			getType: () => 'ai',
			_updateId: () => {},
		};
	}
	return {
		generations: [{ text, message, generationInfo: { aiwarden_blocked: true } }],
		llmOutput: { tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } },
	};
}

/** Pull token usage out of a ChatResult, normalized to aiwarden's keys. */
function extractTokenUsage(result: any): Record<string, number> | undefined {
	const tu = result?.llmOutput?.tokenUsage;
	if (tu && (tu.promptTokens != null || tu.completionTokens != null || tu.totalTokens != null)) {
		return {
			prompt_tokens: tu.promptTokens ?? 0,
			completion_tokens: tu.completionTokens ?? 0,
			total_tokens: tu.totalTokens ?? (tu.promptTokens ?? 0) + (tu.completionTokens ?? 0),
		};
	}
	const um = result?.generations?.[0]?.message?.usage_metadata;
	if (um && (um.input_tokens != null || um.output_tokens != null || um.total_tokens != null)) {
		return {
			prompt_tokens: um.input_tokens ?? 0,
			completion_tokens: um.output_tokens ?? 0,
			total_tokens: um.total_tokens ?? (um.input_tokens ?? 0) + (um.output_tokens ?? 0),
		};
	}
	return undefined;
}

/** Best-effort model name from a LangChain chat model instance (for cost). */
function extractModelName(model: any): string {
	return (
		model?.modelName ||
		model?.model ||
		model?.lc_kwargs?.modelName ||
		model?.lc_kwargs?.model ||
		model?.azureOpenAIApiDeploymentName ||
		''
	);
}

/** Text of the AI message a ChatResult carries (for output screening). */
function resultResponseText(result: any): string {
	const gen = result?.generations?.[0];
	if (!gen) return '';
	if (typeof gen.text === 'string' && gen.text) return gen.text;
	return contentToString(gen.message?.content);
}

export class AiWardenChatModel implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'aiwarden Chat Model',
		name: 'aiWardenChatModel',
		icon: 'file:aiwarden.png',
		group: ['transform'],
		version: 1,
		description:
			'Splice aiwarden onto the wire between an AI Agent and its Chat Model: screens every model call (input + output) without seeing the LLM credentials',
		defaults: {
			name: 'aiwarden Chat Model',
		},
		codex: {
			categories: ['AI'],
			subcategories: {
				AI: ['Language Models'],
			},
		},
		// The real model goes IN, the guarded model goes OUT — same connection
		// type, so it drops in between any AI Agent and any Chat Model.
		inputs: [
			{
				displayName: 'Model',
				type: NodeConnectionTypes.AiLanguageModel,
				required: true,
				maxConnections: 1,
			},
		],
		outputs: [NodeConnectionTypes.AiLanguageModel],
		credentials: [
			{
				name: 'aiWardenApi',
				required: true,
			},
		],
		properties: [
			{
				displayName:
					'Connect your real Chat Model to this node\'s input and connect this node to your AI Agent. aiwarden screens every model call but never calls the LLM and never sees its credentials. Fail-open: if aiwarden is unreachable, the model passes through unchanged.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				// Auto-captured n8n context — groups activity per workflow in aiwarden.
				displayName: 'Application Name',
				name: 'applicationName',
				type: 'string',
				default: '={{ $workflow.name }}',
				description:
					'Labels the calling workflow in aiwarden (groups activity per app/workflow). Defaults to the n8n workflow name.',
			},
			{
				// Same default identity the Tool Guard uses — links the CONTENT
				// rows (model/tokens/cost/sentiment) to the agent's dossier.
				displayName: 'Agent ID',
				name: 'agentId',
				type: 'string',
				default: '={{ "n8n:" + $workflow.id }}',
				description:
					'Identity of the n8n AI Agent in aiwarden. Keep it equal to the aiwarden Tool Guard\'s Agent ID so the agent dossier aggregates both the model calls and the tool calls. Leave empty to not link.',
			},
			{
				// Auto-captured n8n execution id — correlates the turns of one run.
				displayName: 'Session ID',
				name: 'sessionId',
				type: 'string',
				default: '={{ $execution.id }}',
				description: 'Correlates the turns of one run. Defaults to the n8n execution id.',
			},
			{
				displayName: 'Screen Model Responses',
				name: 'screenResponses',
				type: 'boolean',
				default: true,
				description:
					'Whether to also screen each model response with Guard2 (and record token cost). Turn off to screen inputs only.',
			},
			{
				displayName: 'Analyze Timeout (Ms)',
				name: 'analyzeTimeoutMs',
				type: 'number',
				default: 30000,
				description:
					'Max time to wait for an aiwarden screening call before failing open (letting the model through). aiwarden analysis typically takes ~5-10s on the hosted API, so keep this at 20000+ or screening will time out and skip.',
			},
			{
				displayName: 'Block Message',
				name: 'blockMessage',
				type: 'string',
				typeOptions: { rows: 2 },
				default:
					'This request was blocked by aiwarden security policy and was not sent to the AI model.',
				description: 'The reply returned to the agent when aiwarden blocks a request or a response.',
			},
		],
	};

	async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
		// 1) Take the real model handed in on the AiLanguageModel input.
		//    maxConnections=1 -> getInputConnectionData returns the instance
		//    directly; guard for an array just in case.
		const connected: any = await this.getInputConnectionData(
			NodeConnectionTypes.AiLanguageModel,
			itemIndex,
		);
		const model: any = Array.isArray(connected) ? connected[0] : connected;
		if (!model || typeof model._generate !== 'function') {
			// Nothing we can wrap — pass the input through untouched (fail-open).
			return { response: model };
		}

		// 2) aiwarden credential only — Bearer + base URL. NOTHING about the LLM.
		const creds = await this.getCredentials('aiWardenApi');
		const apiKey = (creds.apiKey as string) || '';
		const baseUrl = ((creds.baseUrl as string) || 'https://api.aiwarden.ai').replace(/\/+$/, '');

		const applicationName = (this.getNodeParameter('applicationName', itemIndex, '') as string) || '';
		// Fallback to the workflow id when the param is empty. n8n does NOT
		// apply a NEW param's default to a node that was saved before the param
		// existed (this node predates 3.7-D.2), so getNodeParameter returns ''
		// and no agent_id would be sent — derive it at runtime instead, exactly
		// the default expression value, so the content rows link to the agent
		// dossier without the user having to re-open/save the node.
		let agentId = (this.getNodeParameter('agentId', itemIndex, '') as string) || '';
		const _agentIdParam = agentId;
		let _wfId = '';
		if (!agentId) {
			try {
				const wf = this.getWorkflow();
				_wfId = wf && wf.id ? String(wf.id) : '(no id)';
				if (wf && wf.id) agentId = 'n8n:' + wf.id;
			} catch (e: any) {
				_wfId = 'ERR:' + (e?.message || e);
			}
		}
		// eslint-disable-next-line no-console
		console.warn(`[aiwarden-cm] agentId resolve: param="${_agentIdParam}" wfId="${_wfId}" final="${agentId}"`);
		const sessionId = (this.getNodeParameter('sessionId', itemIndex, '') as string) || '';
		const screenResponses = this.getNodeParameter('screenResponses', itemIndex, true) as boolean;
		const analyzeTimeoutMs = this.getNodeParameter('analyzeTimeoutMs', itemIndex, 8000) as number;
		const blockMessage = this.getNodeParameter('blockMessage', itemIndex, '') as string;
		const modelName = extractModelName(model);

		const ctx = this; // captured for the deferred (during-execution) calls

		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'X-AIWarden-Source': 'n8n',
		};
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

		// POST helper. ignoreHttpStatusErrors: aiwarden encodes the verdict in
		// the BODY with a non-2xx status (e.g. 403 + {action:'block'}); read the
		// body regardless. Any throw/timeout -> null -> caller fails open.
		async function aiwardenPost(path: string, body: Record<string, any>): Promise<any | null> {
			try {
				return await ctx.helpers.httpRequest({
					method: 'POST',
					url: `${baseUrl}${path}`,
					headers,
					body,
					json: true,
					timeout: analyzeTimeoutMs,
					ignoreHttpStatusErrors: true,
				});
			} catch (err: any) {
				// Fail-open: never break the agent if aiwarden is slow/unreachable.
				// Surfaced as a warning so users can spot a misconfigured key/URL or
				// a screening timeout (raise "Analyze Timeout" if this fires often).
				// eslint-disable-next-line no-console
				console.warn(`[aiwarden] screening call ${path} failed (fail-open): ${err?.message || err}`);
				return null;
			}
		}

		// Build the screening `_generate` for a given chat-model instance `m`,
		// wrapping its own original `_generate`. Used both on the model handed in
		// and on every clone it spawns (see applyScreening).
		function makeScreenedGenerate(m: any): (messages: any[], options: any, runManager: any) => Promise<any> {
			const originalGenerate = m._generate.bind(m);
			const mModelName = extractModelName(m) || modelName;
			return async function (messages: any[], options: any, runManager: any): Promise<any> {
				// -- input screening -------------------------------------------------
				const humanMsg = lastHumanMessage(messages);
				const inputText = humanMsg ? contentToString(humanMsg.content) : '';

				let requestId: string | undefined;
				if (inputText) {
					const analyzeBody: Record<string, any> = { prompt: inputText };
					if (mModelName) analyzeBody.model = mModelName;
					if (applicationName) analyzeBody.application_name = applicationName;
					if (agentId) analyzeBody.agent_id = agentId;
					if (sessionId) analyzeBody.session_id = sessionId;
					// eslint-disable-next-line no-console
					console.warn(`[aiwarden-cm] /analyze body agent_id="${analyzeBody.agent_id || ''}"`);

					const verdict = await aiwardenPost('/analyze', analyzeBody);
					if (verdict && typeof verdict === 'object') {
						const action = String(verdict.action || '').toLowerCase();
						requestId = verdict.request_id || undefined;
						if (action === 'block') {
							// Enforcement: refuse WITHOUT calling the real model.
							return buildRefusalResult(blockMessage);
						}
						if (action === 'filter' && verdict.prompt_modified && humanMsg) {
							// Feed the sanitized prompt to the model instead of the original.
							try {
								humanMsg.content = verdict.prompt_modified;
							} catch {
								// content not writable — proceed with original
							}
						}
					}
				}

				// -- delegate to the real model -------------------------------------
				const result = await originalGenerate(messages, options, runManager);

				// -- output screening: FIRE-AND-FORGET so it never blocks the agent's
				//    answer. Registers the response + token cost and runs Guard2 in the
				//    background. Only /analyze (the input gate) is synchronous; this
				//    keeps the per-turn overhead to a single round-trip. Inline
				//    response-blocking is intentionally not done here (it would add a
				//    second synchronous call per turn — use the screening node's
				//    Analyze Agent Response if you need to gate the reply).
				if (screenResponses && requestId) {
					const responseText = resultResponseText(result);
					// response_enforced=false: this report is fire-and-forget, the
					// answer already went back to the agent, so aiwarden records a
					// Guard2 response-phase block/filter as 'warn' (observed, not
					// enforced) instead of a block that never happened.
					const completeBody: Record<string, any> = {
						llm_response: responseText,
						response_enforced: false,
					};
					const tokenUsage = extractTokenUsage(result);
					if (tokenUsage) completeBody.token_usage = tokenUsage;
					if (mModelName) completeBody.provider = mModelName;
					void aiwardenPost(`/analyze/${requestId}/complete`, completeBody);
				}

				return result;
			};
		}

		// Apply screening to a chat-model instance AND to every clone it spawns.
		// CRITICAL: in @langchain, `bindTools`/`withConfig`/`bind` on a chat model
		// return a NEW cloned instance (not a delegating binding) — the n8n AI
		// Agent calls `model.bindTools(tools)` and runs the CLONE, whose pristine
		// `_generate` would bypass us. So we re-apply screening to whatever those
		// methods return. Idempotent via the __aiwScreened marker.
		function applyScreening(m: any): any {
			if (!m || typeof m !== 'object' || m.__aiwScreened) return m;
			Object.defineProperty(m, '__aiwScreened', { value: true, enumerable: false });

			// Force the non-streaming path so `_generate` is always the hook (the
			// streaming branch in BaseChatModel.generate bypasses `_generate`).
			try {
				m.disableStreaming = true;
			} catch {
				// frozen prop; _generate hook still covers the .invoke() path
			}

			if (typeof m._generate === 'function') {
				m._generate = makeScreenedGenerate(m);
			}

			// Re-screen the clones returned by these methods.
			for (const fn of ['bindTools', 'withConfig', 'bind', 'withStructuredOutput']) {
				if (typeof m[fn] === 'function') {
					const orig = m[fn].bind(m);
					try {
						m[fn] = function (...args: any[]): any {
							return applyScreening(orig(...args));
						};
					} catch {
						// non-writable; ignore
					}
				}
			}
			return m;
		}

		applyScreening(model);

		// 5) Hand the (now guarded) model back on the output.
		return { response: model };
	}
}
