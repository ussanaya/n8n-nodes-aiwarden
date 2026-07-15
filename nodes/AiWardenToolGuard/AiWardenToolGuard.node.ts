import {
	NodeConnectionTypes,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
	type ISupplyDataFunctions,
	type SupplyData,
} from 'n8n-workflow';

// =============================================================================
// aiwarden Tool Guard — a guardrail you splice ONTO THE WIRE between an n8n AI
// Agent and one of its tools.
//
//   AI Agent  --(ai_tool)-->  aiwarden Tool Guard  --(ai_tool)-->  your HubSpot/Gmail/... tool
//
// The customer's tool is INTACT: its credentials stay in n8n, never in
// aiwarden. aiwarden does NOT execute the tool. Per tool-call the guard:
//   1. POST /api/agent/v1/execute  (action_type=tool_use, tool_execution=caller)
//      -> aiwarden runs the agent governance it already has: agent status
//         (disabled/paused block), managed-users channel 'agent', policies
//         3-layer (tool_pattern allow/deny), routing rules applies_to=agent,
//         threat detection, rate limits. The agent auto-registers on first
//         sight (status='discovered' -> passthrough until an admin activates).
//   2. deny / require_approval -> the REAL TOOL IS NOT EXECUTED; the agent
//      receives a refusal string as the tool's observation instead.
//      (v1 limitation: a tool-call is synchronous, it cannot wait for a human,
//      so pending_approval is enforced as deny. Inline approval = later phase.)
//   3. allow -> execute the real tool (delegated) and return its result.
//
// TWO execution modes, because n8n agents invoke tools two different ways:
//   - `execute()` (PRIMARY on n8n >= 1.12x): the Tools Agent V3 dispatches each
//     tool-call back to the workflow engine (EngineRequest), which runs the
//     tool's SOURCE NODE — this node — as a graph node with the tool args as
//     its input item. Our execute() gates the call and, on allow, invokes the
//     downstream tool in-process. (Without an explicit execute(), n8n assigns
//     a declarative RoutingNode execute to any node lacking one —
//     `shouldAssignExecuteMethod` does not check supplyData — which then fires
//     an HTTP request with no URL: the ERR_INVALID_URL we debugged live.)
//   - `supplyData()` (legacy/V2 agents, AgentExecutor in-process): hands back
//     the same tool instance with its `func` patched to gate before running.
//
// Fail-open by design: any /execute error/timeout lets the real tool run —
// aiwarden is never on the critical path.
//
// Caveat (honest): best-effort, per-workflow — the workflow maker can wire the
// tool straight to the agent and skip the guard. NOT a tenant-wide control.
// =============================================================================

/** Duck-typed Toolkit check (a toolkit node supplies several tools). */
function isToolkit(obj: any): boolean {
	return !!obj && typeof obj === 'object' && typeof obj.getTools === 'function';
}

/** Best-effort name of a LangChain tool. */
function toolName(tool: any): string {
	return (tool && typeof tool.name === 'string' && tool.name) || 'unknown_tool';
}

/** Normalize a tool input (string or object) to the tool_params dict. */
function toParamsDict(input: any): Record<string, any> {
	if (input && typeof input === 'object' && !Array.isArray(input)) return input;
	if (input === undefined || input === null) return {};
	return { input };
}

interface GuardConfig {
	apiKey: string;
	baseUrl: string;
	agentId: string;
	applicationName: string;
	sessionId: string;
	executeTimeoutMs: number;
	denyMessage: string;
}

/** Read credential + node parameters (shared by both execution modes). */
async function readGuardConfig(
	ctx: IExecuteFunctions | ISupplyDataFunctions,
	itemIndex: number,
): Promise<GuardConfig> {
	// aiwarden credential only — Bearer + base URL. NOTHING about the tool.
	// Same credential type as the Chat Model node, but the key inside MUST be
	// an agent-channel key (/api/agent/v1/* rejects any other channel).
	const creds = await ctx.getCredentials('aiWardenApi');
	// Fallback to the workflow id when the Agent ID param is empty — n8n does
	// not apply a new param's default to a node saved before it existed, so a
	// runtime derivation keeps the agent identity stable without a re-save.
	let agentId = (ctx.getNodeParameter('agentId', itemIndex, '') as string) || '';
	if (!agentId) {
		try {
			const wf = ctx.getWorkflow();
			if (wf && wf.id) agentId = 'n8n:' + wf.id;
		} catch {
			// no workflow context
		}
	}
	return {
		apiKey: ((creds.apiKey as string) || '').trim(),
		baseUrl: ((creds.baseUrl as string) || 'https://api.aiwarden.ai').trim().replace(/\/+$/, ''),
		agentId: agentId || 'n8n:unknown',
		applicationName: (ctx.getNodeParameter('applicationName', itemIndex, '') as string) || '',
		sessionId: (ctx.getNodeParameter('sessionId', itemIndex, '') as string) || '',
		executeTimeoutMs: ctx.getNodeParameter('executeTimeoutMs', itemIndex, 10000) as number,
		denyMessage:
			(ctx.getNodeParameter('denyMessage', itemIndex, '') as string) ||
			'Blocked by aiwarden policy.',
	};
}

/**
 * Build the gate: one POST /api/agent/v1/execute per tool-call. Returns
 *   { allowed: true }                    -> run the real tool
 *   { allowed: false, reason: string }   -> refuse, do NOT run the tool
 * Fail-open: any network/timeout error -> allowed.
 */
function makeGate(ctx: IExecuteFunctions | ISupplyDataFunctions, cfg: GuardConfig) {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'X-AIWarden-Source': 'n8n',
	};
	if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

	// Step counter — orders the tool-calls this context sees.
	let stepNumber = 0;

	return async function gateToolCall(
		name: string,
		params: Record<string, any>,
	): Promise<{ allowed: boolean; reason?: string }> {
		stepNumber += 1;
		const body: Record<string, any> = {
			agent_id: cfg.agentId,
			action_type: 'tool_use',
			tool_name: name,
			tool_params: params,
			// The tool runs HERE in n8n — aiwarden must gate, not execute,
			// and must not require the tool to exist in its MCP catalog.
			tool_execution: 'caller',
			step_number: stepNumber,
		};
		if (cfg.sessionId) body.session_id = cfg.sessionId;
		if (cfg.applicationName) body.metadata = { application_name: cfg.applicationName };

		let verdict: any;
		try {
			// ignoreHttpStatusErrors: deny verdicts arrive as 403/429 with a
			// JSON body ({detail} or {action:'block'}) — read it regardless.
			verdict = await ctx.helpers.httpRequest({
				method: 'POST',
				url: `${cfg.baseUrl}/api/agent/v1/execute`,
				headers,
				body,
				json: true,
				timeout: cfg.executeTimeoutMs,
				ignoreHttpStatusErrors: true,
			});
		} catch (err: any) {
			// Fail-open: never break the agent if aiwarden is slow/unreachable.
			// eslint-disable-next-line no-console
			console.warn(`[aiwarden-tg] /execute failed (fail-open): ${err?.message || err}`);
			return { allowed: true };
		}

		if (!verdict || typeof verdict !== 'object') {
			// A non-JSON body means the Base URL is answered by something that is
			// NOT the aiwarden agent gateway (wrong port/host). Fail-open, loudly.
			// eslint-disable-next-line no-console
			console.warn(
				`[aiwarden-tg] NON-JSON verdict (fail-open) — check the credential Base URL. typeof=${typeof verdict} body=${String(verdict).slice(0, 120)}`,
			);
			return { allowed: true };
		}

		// 403/429 bodies carry {detail} and no action — agent disabled/paused,
		// managed-user denied, rate limit. All of them are a deny.
		if (verdict.detail && !verdict.action) {
			return { allowed: false, reason: String(verdict.detail) };
		}

		const action = String(verdict.action || '').toLowerCase();
		// eslint-disable-next-line no-console
		console.warn(`[aiwarden-tg] verdict action=${action || 'n/a'} reason=${verdict.reason || ''}`);
		if (action === 'block') {
			return { allowed: false, reason: String(verdict.reason || 'denied by policy') };
		}
		if (action === 'pending_approval') {
			// v1: a synchronous tool-call cannot wait for a human -> enforce as
			// deny and tell the agent why. Inline approval is a later phase.
			return {
				allowed: false,
				reason:
					'this tool call requires human approval in aiwarden (pending_approval). It was not executed.',
			};
		}
		// allow / warn / passthrough (and anything unknown) -> let it run.
		return { allowed: true };
	};
}

export class AiWardenToolGuard implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'aiwarden Tool Guard',
		name: 'aiWardenToolGuard',
		icon: 'file:aiwarden.png',
		group: ['transform'],
		version: 1,
		description:
			'Splice aiwarden onto the wire between an AI Agent and one of its tools: every tool-call is gated by aiwarden agent governance (policies, routing rules, managed users) before the tool runs',
		defaults: {
			name: 'aiwarden Tool Guard',
		},
		codex: {
			categories: ['AI'],
			subcategories: {
				AI: ['Tools'],
			},
		},
		// The real tool goes IN, the guarded tool goes OUT — same connection
		// type, so it drops in between any AI Agent and any tool.
		inputs: [
			{
				displayName: 'Tool',
				type: NodeConnectionTypes.AiTool,
				required: true,
				maxConnections: 1,
			},
		],
		outputs: [NodeConnectionTypes.AiTool],
		credentials: [
			{
				name: 'aiWardenApi',
				required: true,
			},
		],
		properties: [
			{
				displayName:
					'Connect your real tool to this node\'s input and connect this node to your AI Agent\'s Tool input. IMPORTANT: the credential must hold an aiwarden API key of channel AGENT (not the api-channel key the Chat Model node uses). Fail-open: if aiwarden is unreachable, the tool runs unchanged.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				// Stable agent identity — n8n has no native agent id, so the
				// workflow id is the closest stable anchor. One AI Agent per
				// workflow is the common case; override for multi-agent flows.
				displayName: 'Agent ID',
				name: 'agentId',
				type: 'string',
				default: '={{ "n8n:" + $workflow.id }}',
				description:
					'Identity of the n8n AI Agent in aiwarden (dossier, policies, AAIGS). Defaults to n8n:&lt;workflow id&gt;. First call auto-registers it as "discovered" (passthrough) until an admin activates it.',
			},
			{
				displayName: 'Application Name',
				name: 'applicationName',
				type: 'string',
				default: '={{ $workflow.name }}',
				description:
					'Labels the calling workflow in aiwarden (groups activity per app/workflow). Defaults to the n8n workflow name.',
			},
			{
				displayName: 'Session ID',
				name: 'sessionId',
				type: 'string',
				default: '={{ $execution.id }}',
				description: 'Correlates the tool-calls of one run. Defaults to the n8n execution id.',
			},
			{
				displayName: 'Execute Timeout (Ms)',
				name: 'executeTimeoutMs',
				type: 'number',
				default: 10000,
				description:
					'Max time to wait for the aiwarden governance verdict before failing open (letting the tool run). The /execute policy check is a lookup, not a full content analysis — typically &lt;1s.',
			},
			{
				displayName: 'Deny Message',
				name: 'denyMessage',
				type: 'string',
				typeOptions: { rows: 2 },
				default:
					'This tool call was blocked by aiwarden agent governance policy. The tool was not executed.',
				description:
					'The observation returned to the agent when aiwarden denies a tool-call. The reason from aiwarden is appended when available.',
			},
		],
	};

	// ── PRIMARY mode: engine-dispatched tool-call (Tools Agent V3) ───────────
	// The agent hands the tool-call to the workflow engine, which runs THIS
	// node with the tool args as its input item. Gate, then delegate to the
	// downstream tool (in-process) or refuse.
	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();

		const cfg = await readGuardConfig(this, 0);
		const gate = makeGate(this, cfg);

		// The downstream tool (the real one). Toolkits cannot be engine-dispatched
		// through the guard in v1: the incoming args do not say WHICH tool of the
		// kit was requested — refuse honestly instead of guessing.
		const connected: any = await this.getInputConnectionData(NodeConnectionTypes.AiTool, 0);
		const tool: any = Array.isArray(connected) ? connected[0] : connected;

		const out: INodeExecutionData[] = [];
		for (const item of items) {
			const toolArgs = toParamsDict(item.json);

			if (!tool || typeof tool.invoke !== 'function') {
				out.push({
					json: {
						response: isToolkit(tool)
							? 'aiwarden Tool Guard: toolkit inputs are not supported in engine-dispatch mode yet — connect a single tool to the guard.'
							: 'aiwarden Tool Guard: no executable tool connected to the guard input.',
					},
				});
				continue;
			}

			const verdict = await gate(toolName(tool), toolArgs);
			if (!verdict.allowed) {
				// Enforcement: the REAL TOOL IS NOT EXECUTED. The agent receives
				// the refusal as the tool's observation and can adapt.
				out.push({
					json: {
						response: `${cfg.denyMessage}${verdict.reason ? ` Reason: ${verdict.reason}` : ''}`,
					},
				});
				continue;
			}

			try {
				const result = await tool.invoke(toolArgs);
				out.push({
					json:
						result !== null && typeof result === 'object'
							? result
							: { response: result ?? '' },
				});
			} catch (err: any) {
				// Surface the tool's own failure as an observation (same contract
				// n8n uses for node-as-tool errors) instead of failing the run.
				out.push({
					json: { response: `Error during tool execution: ${err?.message || String(err)}` },
				});
			}
		}
		return [out];
	}

	// ── Legacy mode: in-process invocation (AgentExecutor / V2 agents) ───────
	// Hands back the same tool instance with its execution patched to gate.
	async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
		// Take the real tool handed in on the AiTool input. maxConnections=1
		// -> usually the instance directly; guard for an array just in case.
		// A toolkit node (e.g. an MCP client) supplies SEVERAL tools through
		// one connection — wrap each of them.
		const connected: any = await this.getInputConnectionData(NodeConnectionTypes.AiTool, itemIndex);
		const supplied: any = Array.isArray(connected) ? connected[0] : connected;
		if (!supplied || typeof supplied !== 'object') {
			// Nothing we can wrap — pass the input through untouched (fail-open).
			return { response: supplied };
		}

		const cfg = await readGuardConfig(this, itemIndex);
		const gate = makeGate(this, cfg);

		/** The guarded executor both hooks share: gate, then delegate or refuse. */
		function makeGuardedExecutor(name: string, original: (...a: any[]) => any) {
			return async function (...args: any[]): Promise<any> {
				const verdict = await gate(name, toParamsDict(args[0]));
				if (!verdict.allowed) {
					// Enforcement: refuse WITHOUT executing the real tool. Tools must
					// return a string observation — a throw would abort the whole
					// agent run instead of letting it adapt.
					return `${cfg.denyMessage}${verdict.reason ? ` Reason: ${verdict.reason}` : ''}`;
				}
				return original(...args);
			};
		}

		// Wrap the execution of a single LangChain tool IN PLACE. Patching in
		// place (like the Chat Model node patches `_generate`) needs no langchain
		// import, which would not resolve from ~/.n8n/custom.
		//
		// PRIMARY hook: the `func` property (DynamicTool / DynamicStructuredTool /
		// N8nTool — every n8n-built tool). Every execution path funnels into it
		// (invoke -> call -> _call -> this.func), and clone paths that CAPTURE the
		// property inherit the guard: N8nTool.asDynamicTool() destructures
		// `const { func } = this` at call time (verified on the n8n 1.120.4 dist),
		// and RunnableBinding (withConfig/bind) delegates back to the original
		// instance. One hook, gated exactly once, survives the clones.
		// FALLBACK: Tool subclasses without `func` — hook `_call` (both agent
		// entry points funnel into it after schema validation).
		function applyGuard(tool: any): any {
			if (!tool || typeof tool !== 'object' || tool.__aiwGuarded) return tool;
			const name = toolName(tool);

			if (typeof tool.func === 'function') {
				Object.defineProperty(tool, '__aiwGuarded', { value: true, enumerable: false });
				tool.func = makeGuardedExecutor(name, tool.func.bind(tool));
				return tool;
			}

			if (typeof tool._call !== 'function') return tool; // not a runnable tool — pass through
			Object.defineProperty(tool, '__aiwGuarded', { value: true, enumerable: false });
			tool._call = makeGuardedExecutor(name, tool._call.bind(tool));

			// Funcless tools only: re-guard clones returned by clone-producing
			// methods, since the `_call` patch lives on this instance alone.
			for (const fn of ['withConfig', 'bind']) {
				if (typeof tool[fn] === 'function') {
					const orig = tool[fn].bind(tool);
					try {
						tool[fn] = function (...args: any[]): any {
							return applyGuard(orig(...args));
						};
					} catch {
						// non-writable; the _call hook on this instance still covers
						// delegating bindings (RunnableBinding calls bound._call).
					}
				}
			}
			return tool;
		}

		if (isToolkit(supplied)) {
			// Guard every tool the toolkit exposes; hand back the same toolkit.
			try {
				for (const t of supplied.getTools() || []) applyGuard(t);
			} catch {
				// fail-open: unguarded toolkit is better than a broken agent
			}
			return { response: supplied };
		}

		return { response: applyGuard(supplied) };
	}
}
