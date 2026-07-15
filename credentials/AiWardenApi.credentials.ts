import type {
	IAuthenticateGeneric,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class AiWardenApi implements ICredentialType {
	name = 'aiWardenApi';

	displayName = 'aiwarden API';

	documentationUrl = 'https://aiwarden.ai';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'An aiwarden API-channel key with the analyze:prompt scope (created in the aiwarden user portal, API Keys section). Enter the raw key WITHOUT the "Bearer " prefix — the node adds it.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.aiwarden.ai',
			required: true,
			description: 'The aiwarden Core API base URL. Change only for self-hosted deployments.',
		},
	];

	// The key is sent as `Authorization: Bearer <apiKey>` on every request.
	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};
}
