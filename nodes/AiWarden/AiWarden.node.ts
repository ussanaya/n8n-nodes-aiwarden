import {
	NodeConnectionTypes,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

// Declarative node: every operation maps directly to an aiwarden Core API call.
// No LLM is invoked. The node screens text and returns an allow / warn / filter /
// block verdict the workflow can branch on. aiwarden is a best-effort guardrail
// for a single workflow, NOT a tenant-wide control — keep it off the critical
// path and fail open on error (see README).
export class AiWarden implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'aiwarden',
		name: 'aiWarden',
		icon: 'file:aiwarden.png',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Screen text for AI security threats with aiwarden (no LLM invoked)',
		defaults: {
			name: 'aiwarden',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'aiWardenApi',
				required: true,
			},
		],
		requestDefaults: {
			baseURL: '={{$credentials.baseUrl}}',
			// Fail-open: aiwarden must never be a critical-path hang. Bound every
			// call so a slow/stalled endpoint errors instead of spinning forever;
			// pair with the node's "Continue On Fail" to let the workflow proceed.
			timeout: 20000,
			// aiwarden returns the verdict in the BODY with a non-2xx HTTP status
			// when it acts (e.g. 403 with {"action":"block",...}). Read the body
			// regardless of status so the workflow can branch on `action`; only an
			// explicit action="block" should stop the flow. Genuine errors come back
			// as {"status":"error",...} (no `action`) and naturally fall through
			// (fail-open) rather than throwing.
			ignoreHttpStatusErrors: true,
			headers: {
				'Content-Type': 'application/json',
				// Fixed channel attribution: every call from this node lands in
				// aiwarden under the dedicated `n8n` channel.
				'X-AIWarden-Source': 'n8n',
			},
		},
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'analyzeText',
				options: [
					{
						name: 'Analyze Text',
						value: 'analyzeText',
						action: 'Analyze text for AI security threats',
						description:
							'Screen an incoming message before your workflow acts on it. Branch on the returned "action".',
						routing: {
							request: {
								method: 'POST',
								url: '/analyze',
							},
						},
					},
					{
						name: 'Analyze Agent Response',
						value: 'analyzeResponse',
						action: 'Analyze an agent response for AI security threats',
						description:
							"Screen a drafted reply before it is shown. Pass the request_id from a prior Analyze Text. Branch on the returned \"status\".",
						routing: {
							request: {
								method: 'POST',
								url: '=/analyze/{{$parameter.requestId}}/complete',
							},
						},
					},
				],
			},

			// ---- Analyze Text ----------------------------------------------------
			{
				displayName: 'Text',
				name: 'prompt',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				required: true,
				description: "The text to analyze (e.g. the end user's message to your workflow)",
				displayOptions: {
					show: { operation: ['analyzeText'] },
				},
				routing: {
					send: { type: 'body', property: 'prompt' },
				},
			},
			{
				// (B) Visible so the AI Model shows up in aiwarden analytics, and so
				// the model is on record for cost attribution. Metadata only — the
				// node does not call the model; pass the same model your AI node uses.
				displayName: 'Model',
				name: 'model',
				type: 'string',
				default: '',
				placeholder: 'gpt-4o',
				description:
					'The model your AI node will use downstream (e.g. gpt-4o). Recorded as the AI Model in aiwarden; pass the same value to "Analyze Agent Response" with token usage to get cost.',
				displayOptions: {
					show: { operation: ['analyzeText'] },
				},
				routing: {
					send: { type: 'body', property: 'model' },
				},
			},
			{
				// (A) Auto-captured n8n context. Defaults to the workflow name so this
				// activity is grouped per workflow in aiwarden governance / apps.
				displayName: 'Application Name',
				name: 'applicationName',
				type: 'string',
				default: '={{ $workflow.name }}',
				description:
					'Labels the calling workflow in aiwarden (groups activity per app/workflow). Defaults to the n8n workflow name; override if you want a custom label.',
				displayOptions: {
					show: { operation: ['analyzeText'] },
				},
				routing: {
					send: { type: 'body', property: 'application_name' },
				},
			},
			{
				// (A) Auto-captured n8n execution id, so every turn of a run correlates.
				displayName: 'Session ID',
				name: 'sessionId',
				type: 'string',
				default: '={{ $execution.id }}',
				description:
					'Correlates the turns of one run. Defaults to the n8n execution id; pass the same value to "Analyze Agent Response".',
				displayOptions: {
					show: { operation: ['analyzeText'] },
				},
				routing: {
					send: { type: 'body', property: 'session_id' },
				},
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: { operation: ['analyzeText'] },
				},
				options: [
					{
						displayName: 'User Email',
						name: 'user_email',
						type: 'string',
						default: '',
						description: 'Email of the end user, for attribution in aiwarden analytics',
						routing: { send: { type: 'body', property: 'user_email' } },
					},
					{
						displayName: 'User Name',
						name: 'user_name',
						type: 'string',
						default: '',
						description: 'Display name of the end user',
						routing: { send: { type: 'body', property: 'user_name' } },
					},
					{
						displayName: 'Department',
						name: 'department',
						type: 'string',
						default: '',
						description: 'Department of the end user, for identity context',
						routing: { send: { type: 'body', property: 'department' } },
					},
				],
			},

			// ---- Analyze Agent Response -----------------------------------------
			{
				displayName: 'Request ID',
				name: 'requestId',
				type: 'string',
				default: '',
				required: true,
				description:
					'The request_id returned by Analyze Text for this turn (e.g. {{ $(\'aiwarden\').item.json.request_id }}).',
				displayOptions: {
					show: { operation: ['analyzeResponse'] },
				},
			},
			{
				displayName: 'Agent Response',
				name: 'llmResponse',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				required: true,
				description: 'The drafted reply to screen before it is shown to the end user',
				displayOptions: {
					show: { operation: ['analyzeResponse'] },
				},
				routing: {
					send: { type: 'body', property: 'llm_response' },
				},
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFieldsResponse',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: { operation: ['analyzeResponse'] },
				},
				options: [
					{
						displayName: 'Provider / Model',
						name: 'provider',
						type: 'string',
						default: '',
						placeholder: 'gpt-4o',
						description: 'The model/provider that produced the reply (e.g. gpt-4o). Used for cost.',
						routing: { send: { type: 'body', property: 'provider' } },
					},
					{
						// (C) Token usage -> aiwarden computes cost and surfaces it in
						// ai-governance / apps. Map these from your AI node's output
						// (field names vary by node, e.g. {{ $json.tokenUsage.promptTokens }}).
						displayName: 'Prompt Tokens',
						name: 'promptTokens',
						type: 'number',
						default: 0,
						description: "Input tokens your AI node reported. Map from its output (e.g. {{ $json.tokenUsage.promptTokens }}).",
						routing: { send: { type: 'body', property: 'token_usage.prompt_tokens' } },
					},
					{
						displayName: 'Completion Tokens',
						name: 'completionTokens',
						type: 'number',
						default: 0,
						description: "Output tokens your AI node reported. Map from its output (e.g. {{ $json.tokenUsage.completionTokens }}).",
						routing: { send: { type: 'body', property: 'token_usage.completion_tokens' } },
					},
					{
						displayName: 'Total Tokens',
						name: 'totalTokens',
						type: 'number',
						default: 0,
						description: 'Total tokens (optional; aiwarden can derive it from prompt + completion).',
						routing: { send: { type: 'body', property: 'token_usage.total_tokens' } },
					},
					{
						displayName: 'LLM Latency (ms)',
						name: 'llmLatencyMs',
						type: 'number',
						default: 0,
						description: 'How long your AI node took (ms), added to the timeline for end-to-end latency.',
						routing: { send: { type: 'body', property: 'llm_latency_ms' } },
					},
				],
			},
		],
	};
}
