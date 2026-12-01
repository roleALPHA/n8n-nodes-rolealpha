import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { findAgentTools, KIT_PARTS, setUpKit, type KitConfig, type KitPart } from '../../lib/kit';
import { N8nApi } from '../../lib/workflows';
import { PACKAGE_VERSION } from '../../lib/version';

const MODEL_CREDENTIAL = { anthropic: 'anthropicApi', openai: 'openAiApi' } as const;

function hostOf(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return '';
	}
}

/**
 * Sets up the standard workflows of the package in this n8n instance, and the data tables they
 * need: the runner, scheduler and event router with the agent tools, housekeeping, Check the
 * chains, Approve workflow drafts and Workflows follow the organisation. Run it once after
 * installing, and again after every update of the package.
 */
export class RoleAlphaSetup implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'roleALPHA Setup',
		name: 'roleAlphaSetup',
		icon: 'file:roleAlpha.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{ $parameter["operation"] === "preview" ? "Preview" : "Set up" }}',
		description: 'Set up the standard roleALPHA workflows in this n8n, ready to run, and keep them up to date',
		defaults: { name: 'roleALPHA Setup' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{ name: 'mcpOAuth2Api', required: true },
			{ name: 'n8nApi', required: true },
			// Approval Seal and the event router's header: Setup makes them itself when none is picked.
			{ name: 'approvalSealApi', required: false },
			{ name: 'smtp', required: true },
			{ name: 'anthropicApi', required: true, displayOptions: { show: { modelProvider: ['anthropic'] } } },
			{ name: 'openAiApi', required: true, displayOptions: { show: { modelProvider: ['openai'] } } },
			{ name: 'httpHeaderAuth', required: false },
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Set Up', value: 'setUp', action: 'Set up the roleALPHA workflows', description: 'Create or update the standard workflows and activate them' },
					{ name: 'Preview', value: 'preview', action: 'Preview the setup', description: 'Show what Set Up would create, update or leave, without changing anything' },
				],
				default: 'setUp',
			},
			{
				displayName: 'Organisation',
				name: 'organisation',
				type: 'string',
				default: '',
				required: true,
				description: 'Your organisation (tenant) in roleALPHA, by name or ID',
			},
			{
				displayName: 'MCP Endpoint URL',
				name: 'endpointUrl',
				type: 'string',
				default: 'https://rolealpha.app/api/mcp',
				required: true,
			},
			{
				displayName: 'n8n URL',
				name: 'n8nUrl',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://n8n.example.com',
				description: 'The public address of this n8n. Links in the mails point there, and its host counts as internal for the builder.',
			},
			{
				displayName: 'Mail From',
				name: 'mailFrom',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'n8n@example.com',
				description: 'Sender of the approval mails and chain reports',
			},
			{
				displayName: 'Language',
				name: 'language',
				type: 'options',
				options: [
					{ name: 'English', value: 'en' },
					{ name: 'German', value: 'de' },
				],
				default: 'en',
				description: 'Language of the chain reports',
			},
			{
				displayName: 'Model Provider',
				name: 'modelProvider',
				type: 'options',
				options: [
					{ name: 'Anthropic', value: 'anthropic' },
					{ name: 'OpenAI', value: 'openai' },
				],
				default: 'anthropic',
				description: 'The chat model the Workflow Builder asks when no rule decides',
			},
			{
				displayName: 'Model',
				name: 'model',
				type: 'string',
				default: 'claude-opus-5-5',
				required: true,
				description: 'Model ID of the provider',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Activate',
						name: 'activate',
						type: 'boolean',
						default: true,
						description: 'Whether to activate the workflows that start by themselves (schedules, webhooks). Sub-workflows called by other workflows are always activated.',
					},
					{
						displayName: 'Adopt Existing',
						name: 'adoptExisting',
						type: 'boolean',
						default: false,
						description: 'Whether to take over a workflow of the same name, or one on the same webhook path, that was imported by hand before. A backup copy is kept.',
					},
					{
						displayName: 'Chain Check Schedule',
						name: 'chainSchedule',
						type: 'string',
						default: '0 6 * * *',
						description: 'Cron expression of the daily chain check (time zone of this n8n)',
					},
					{
						displayName: 'Code Governing Step',
						name: 'codeGoverningStep',
						type: 'string',
						default: 'automation:workflow-code-changes',
						description: 'Custom ID of the step in roleALPHA whose deciding role approves drafts with Code nodes',
					},
					{
						displayName: 'Decision Workflow',
						name: 'decisionWorkflow',
						type: 'string',
						default: '',
						placeholder: 'Teams: Ask to Decide',
						description: 'Name or ID of your own workflow that asks the people deciding on a step, e.g. with Teams cards (Execute Workflow Trigger; inputs such as stepCustomId, event, keys, deciders). Empty: the event router asks them by mail.',
					},
					{
						displayName: 'Governing Step',
						name: 'governingStep',
						type: 'string',
						default: 'automation:workflow-changes',
						description: 'Custom ID of the step in roleALPHA whose deciding role approves workflow changes and gets the chain reports nobody else answers for',
					},
					{
						displayName: 'Internal Hosts',
						name: 'internalHosts',
						type: 'string',
						default: '',
						placeholder: 'crm-db, helpdesk-*',
						description: 'Comma-separated hosts only this installation reaches, besides this n8n itself (from n8n URL). No proposal may call them.',
					},
					{
						displayName: 'Overwrite Changed',
						name: 'overwriteChanged',
						type: 'boolean',
						default: false,
						description: 'Whether to replace kit workflows that were changed by hand. A backup copy is kept.',
					},
					{
						displayName: 'Parts',
						name: 'parts',
						type: 'multiOptions',
						options: [
							{ name: 'Agent Runner', value: 'runner', description: 'Runs one agent on one step, as that agent' },
							{ name: 'Agent Tool: Draft', value: 'draft', description: 'Lets agents propose changes in roleALPHA as drafts' },
							{ name: 'Agent Tool: Read', value: 'read', description: 'Lets agents read roleALPHA as themselves' },
							{ name: 'Agent Tool: Remember', value: 'remember', description: 'Lets agents remember facts for their roles' },
							{ name: 'Approve Workflow Drafts', value: 'approve', description: 'The links in the approval and undo mails' },
							{ name: 'Check the Chains', value: 'chains', description: 'Daily and after every change: does n8n run every step of every value stream?' },
							{ name: 'Event Router', value: 'router', description: 'One webhook for all systems: an event starts the agents of its step' },
							{ name: 'Housekeeping', value: 'housekeeping', description: 'Nightly clean-up of remembered facts' },
							{ name: 'Scheduler', value: 'scheduler', description: 'Starts steps by their frequency, wakes and escalates waits' },
							{ name: 'Usage', value: 'usage', description: 'Reports what each run consumed to the budget of its agent' },
							{ name: 'Workflows Follow the Organisation', value: 'follow', description: 'The Workflow Builder: changes in roleALPHA become workflow drafts' },
						],
						default: [...KIT_PARTS],
						description: 'Which workflows to set up; the others are not touched. Leave out the builder where another loop already follows the organisation.',
					},
					{
						displayName: 'Agent Tools',
						name: 'agentTools',
						type: 'string',
						default: '',
						placeholder: 'CRM Access, Ticket Access',
						description: 'Comma-separated names or IDs of your own workflows that agents may use as tools (each with an Execute Workflow Trigger that declares its inputs). They check rights themselves.',
					},
					{
						displayName: 'Route Table',
						name: 'routesTable',
						type: 'string',
						default: '',
						placeholder: 'Data table ID',
						description: 'ID of a data table with your routes (event → step custom ID) for Check the chains. Empty: the kit\'s table roleALPHA Routes, if it exists.',
					},
					{
						displayName: 'Time Zone',
						name: 'timeZone',
						type: 'string',
						default: 'Europe/Berlin',
						description: 'Time zone of the scheduler (steps start not before 07:00 there)',
					},
					{
						displayName: 'Runner Workflow',
						name: 'runnerWorkflow',
						type: 'string',
						default: '',
						placeholder: 'roleALPHA: Runner',
						description: 'Name or ID of the workflow that runs an agent on a step; the builder needs it for its templates',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const operation = this.getNodeParameter('operation', 0) as string;
		const options = this.getNodeParameter('options', 0, {}) as IDataObject;
		const provider = (this.getNodeParameter('modelProvider', 0, 'anthropic') as 'anthropic' | 'openai') === 'openai' ? 'openai' : 'anthropic';
		const n8nUrl = String(this.getNodeParameter('n8nUrl', 0) ?? '').trim().replace(/\/+$/, '');
		if (!/^https?:\/\/[^/]+/i.test(n8nUrl)) throw new NodeOperationError(this.getNode(), 'n8n URL must be the public address of this n8n, e.g. https://n8n.example.com');

		// The credentials picked on this node go into every kit workflow, by type.
		const picked = (this.getNode().credentials ?? {}) as Record<string, { id: string | null; name: string }>;
		const credentials: KitConfig['credentials'] = {};
		for (const type of ['mcpOAuth2Api', 'n8nApi', 'approvalSealApi', 'smtp', 'httpHeaderAuth', MODEL_CREDENTIAL[provider]]) {
			const c = picked[type];
			if (c?.id) credentials[type] = { id: c.id, name: c.name };
		}
		const missing = ['mcpOAuth2Api', 'n8nApi', 'smtp', MODEL_CREDENTIAL[provider]].filter((t) => !credentials[t]);
		if (missing.length > 0) throw new NodeOperationError(this.getNode(), `Pick these credentials on this node first: ${missing.join(', ')}`);

		const cfg: KitConfig = {
			organisation: String(this.getNodeParameter('organisation', 0) ?? '').trim(),
			endpointUrl: String(this.getNodeParameter('endpointUrl', 0) ?? '').trim(),
			n8nUrl,
			mailFrom: String(this.getNodeParameter('mailFrom', 0) ?? '').trim(),
			governingStep: String(options.governingStep ?? 'automation:workflow-changes').trim(),
			codeGoverningStep: String(options.codeGoverningStep ?? 'automation:workflow-code-changes').trim(),
			language: this.getNodeParameter('language', 0, 'en') === 'de' ? 'de' : 'en',
			timeZone: String(options.timeZone ?? 'Europe/Berlin').trim() || 'Europe/Berlin',
			credentials,
			model: { provider, name: String(this.getNodeParameter('model', 0) ?? '').trim() },
			runnerWorkflow: String(options.runnerWorkflow ?? '').trim(),
			internalHosts: [hostOf(n8nUrl), ...String(options.internalHosts ?? '').split(',').map((h) => h.trim())].filter(Boolean),
			routesTableId: String(options.routesTable ?? '').trim() || null,
			chainSchedule: String(options.chainSchedule ?? '0 6 * * *').trim() || '0 6 * * *',
			version: PACKAGE_VERSION,
		};
		if (!cfg.organisation) throw new NodeOperationError(this.getNode(), 'Organisation is required');

		const creds = await this.getCredentials('n8nApi');
		const base = String(creds.baseUrl ?? '').replace(/\/+$/, '');
		if (!base) throw new NodeOperationError(this.getNode(), 'The n8n API credential has no base URL');
		const api = new N8nApi(async (method, path, body, qs) =>
			this.helpers.httpRequestWithAuthentication.call(this, 'n8nApi', { method, url: `${base}${path}`, ...(body !== undefined ? { body } : {}), ...(qs ? { qs } : {}), json: true }),
		);

		// The organisation's own tools for the runner; a name that does not exist stops Setup before anything changes.
		const toolRefs = String(options.agentTools ?? '').split(',').map((t) => t.trim()).filter(Boolean);
		if (toolRefs.length > 0) {
			const found = findAgentTools(await api.listWorkflows(), toolRefs);
			if (found.notFound.length > 0) throw new NodeOperationError(this.getNode(), `Agent Tools: no workflow named or with the ID ${found.notFound.join(', ')}`);
			cfg.agentTools = found.tools;
		}

		const decision = String(options.decisionWorkflow ?? '').trim();
		if (decision) {
			const found = findAgentTools(await api.listWorkflows(), [decision]);
			if (found.notFound.length > 0) throw new NodeOperationError(this.getNode(), `Decision Workflow: no workflow named or with the ID ${decision}`);
			cfg.decisionWorkflow = found.tools[0];
		}

		const parts = Array.isArray(options.parts) ? (options.parts as KitPart[]) : undefined;
		const plan = { overwriteChanged: options.overwriteChanged === true, adoptExisting: options.adoptExisting === true, parts, activate: options.activate !== false };
		const steps = await setUpKit(api, cfg, { ...plan, preview: operation === 'preview' });
		return [steps.map((s) => ({ json: { ...s, version: PACKAGE_VERSION } as unknown as IDataObject }))];
	}
}
