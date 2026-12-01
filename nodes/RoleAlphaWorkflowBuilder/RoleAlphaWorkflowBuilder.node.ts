import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeProperties, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { McpClient, type HttpReply } from '../../lib/mcp';
import { findStepByCustomId, McpGraphSource } from '../../lib/graph';
import { checkChain, getValueStream, listValueStreams, normalizeRoutes, onlyChanged, servingWorkflows, valueStreamsOf, type ChainCheck, type Language } from '../../lib/chain';
import { boundEntities, detectChanges, ENTITY_TYPES, MAX_PROPOSE_TRIES, RUNTIME_RELATIONSHIPS, withRetries, type EntityChange, type FeedState, type RetryEntry } from '../../lib/changes';
import {
	affectedWorkflows,
	applyDraft,
	buildPlanInput,
	changedCode,
	checkPlan,
	decidedPlan,
	DEFAULT_NODE_TYPES,
	diffWorkflows,
	discardDraft,
	DRAFT_TAG,
	draftHash,
	draftWorkflow,
	entityContext,
	findRunner,
	MANAGED_TAG,
	N8nApi,
	parseAnswer,
	pruneUndo,
	readBinding,
	reviewHtml,
	ruleDeactivation,
	summarizeOthers,
	summarizeWorkflows,
	triage,
	undoChange,
	type N8nWorkflow,
	type PlanCheck,
	type PlanContext,
} from '../../lib/workflows';
import { issueToken, verifyToken } from '../../lib/approvalToken';
import { AUTONOMY_PREFIX, autonomyEntities, autonomyForAll, classifyRisk, decideAuto, DEFAULT_MAX_AUTO_PER_PASS, limitPass, type Autonomy, type AutonomyLevel } from '../../lib/autonomy';
import { buildDigest, type DigestEntry } from '../../lib/digest';
import { collectRunUsage } from '../../lib/usage';

const show = (operation: string[]) => ({ show: { operation } });
const MCP_OPS = ['detectChanges', 'propose', 'checkChain'];
const N8N_OPS = ['detectChanges', 'listWorkflows', 'propose', 'createDraft', 'readDraft', 'applyDraft', 'discardDraft', 'undo', 'pruneUndo', 'checkChain', 'collectRunUsage'];
const TOKEN_OPS = ['issueTokens', 'verifyToken', 'buildDigest'];

const properties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'Check Chain', value: 'checkChain', action: 'Check whether n8n runs the whole chain of a value stream', description: 'Compares the steps of each value stream in roleALPHA with what starts them in n8n (frequency, routes, workflows) and who does them; names every gap per step, without a model' },
			{ name: 'Detect Changes', value: 'detectChanges', action: 'Detect new, changed and removed entities', description: 'Asks roleALPHA what changed since the last run (list_changes) and keeps what matters for the workflows' },
			{ name: 'List Workflows', value: 'listWorkflows', action: 'List managed workflows', description: 'The n8n workflows bound to roleALPHA entities, with their credentials' },
			{ name: 'Propose', value: 'propose', action: 'Propose a workflow change with a model', description: 'Asks the attached model what a change means for the workflows and checks the answer' },
			{ name: 'Collect Run Usage', value: 'collectRunUsage', action: 'Collect what the runs of the runner consumed', description: 'Tokens per finished run of the runner, read from its executions behind a cursor, for Report Usage' },
			{ name: 'Create Draft', value: 'createDraft', action: 'Create an inactive draft from a proposal', description: 'Stores a checked proposal as an inactive draft workflow that waits for approval' },
			{ name: 'Read Draft', value: 'readDraft', action: 'Read what a draft changes', description: 'Action, target, the changes against the target, and whether Code nodes change, so the approval can go to the right step' },
			{ name: 'Apply Draft', value: 'applyDraft', action: 'Apply an approved draft', description: 'Creates, updates or deactivates the workflow; refuses if the draft or the target changed' },
			{ name: 'Discard Draft', value: 'discardDraft', action: 'Discard a rejected draft', description: 'Deletes a draft; refuses anything that is not a draft' },
			{ name: 'Issue Approval Tokens', value: 'issueTokens', action: 'Issue approve and reject links for one person', description: 'Signed one-time tokens bound to the draft, its hash, the person and the decision' },
			{ name: 'Verify Approval Token', value: 'verifyToken', action: 'Verify the token of an approval link', description: 'Returns draft, hash, person and decision of a valid token; refuses changed or expired ones' },
			{ name: 'Build Digest', value: 'buildDigest', action: 'Build one mail for all changes of a run', description: 'What was applied without asking, with undo links, and what waits for approval, with approve and reject links, for one person' },
			{ name: 'Undo', value: 'undo', action: 'Take back a change applied without asking', description: 'Restores the state before from the undo record; refuses once the workflow changed since' },
			{ name: 'Prune Undo Records', value: 'pruneUndo', action: 'Remove old undo records', description: 'For a scheduler: removes undo records whose links have expired' },
		],
		default: 'detectChanges',
	},
	{
		displayName: 'MCP Endpoint URL',
		name: 'endpointUrl',
		type: 'string',
		default: 'https://rolealpha.app/api/mcp',
		required: true,
		displayOptions: show(MCP_OPS),
	},
	{
		displayName: 'Organisation',
		name: 'organisation',
		type: 'string',
		default: '',
		required: true,
		description: 'Organisation (tenant) name or ID as roleALPHA knows it',
		displayOptions: show(MCP_OPS),
	},

	// ---------------------------------------------------------------- detect
	{
		displayName: 'Watched Types',
		name: 'entityTypes',
		type: 'multiOptions',
		options: ENTITY_TYPES.map((t) => ({ name: t.charAt(0).toUpperCase() + t.slice(1), value: t })),
		default: ['process'],
		description: 'New and changed entities of these types count even without a workflow. Entities a managed workflow is bound to always count.',
		displayOptions: show(['detectChanges']),
	},
	{
		displayName: 'Options',
		name: 'detectOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show(['detectChanges']),
		options: [
			{
				displayName: 'Cursor',
				name: 'cursor',
				type: 'string',
				default: '',
				description: 'Where to go on from, e.g. the cursor of the last run kept elsewhere. Empty: the cursor kept in the workflow itself.',
			},
			{
				displayName: 'Ignored Relationships',
				name: 'ignoreRelationships',
				type: 'string',
				default: RUNTIME_RELATIONSHIPS.join(', '),
				description: 'Comma-separated relationship types read at run time; a change to them changes no workflow',
			},
			{
				displayName: 'Max Pages',
				name: 'maxPages',
				type: 'number',
				default: 20,
				typeOptions: { minValue: 1, maxValue: 100 },
				description: 'Pages of up to 500 changes read per run; the rest waits for the next run',
			},
			{
				displayName: 'Skip Own Changes',
				name: 'skipOwn',
				type: 'boolean',
				default: false,
				description: 'Whether to leave out changes this connection\'s account proposed or approved. Only for an account of its own: with a personal login it would also leave out that person\'s approvals.',
			},
			{
				displayName: 'Start From',
				name: 'since',
				type: 'string',
				default: '',
				placeholder: '2026-11-01T00:00:00Z',
				description: 'Only without a cursor: report changes from this time on. Empty: start now and report nothing from before.',
			},
		],
	},

	// ---------------------------------------------------------------- usage
	{
		displayName: 'Runner Workflow',
		name: 'usageRunner',
		type: 'string',
		default: 'roleALPHA: Runner',
		required: true,
		description: 'Name or ID of the runner whose executions are counted',
		displayOptions: show(['collectRunUsage']),
	},
	{
		displayName: 'Max Executions',
		name: 'usageMax',
		type: 'number',
		default: 100,
		typeOptions: { minValue: 1, maxValue: 500 },
		description: 'Per run of this node; the rest is counted next time',
		displayOptions: show(['collectRunUsage']),
	},

	// ---------------------------------------------------------------- chain
	{
		displayName: 'Value Streams',
		name: 'valueStreams',
		type: 'string',
		default: '',
		placeholder: 'sales:wertstrom-inbound, 243ff747-…',
		description: 'Comma-separated UUIDs or custom IDs of value streams. Empty: those the changes touch, or else every value stream of the organisation.',
		displayOptions: show(['checkChain']),
	},
	{
		displayName: 'Changes',
		name: 'chainChanges',
		type: 'json',
		default: '',
		description: 'Optional: the changes of Detect Changes; then only the value streams above them are checked',
		displayOptions: show(['checkChain']),
	},
	{
		displayName: 'Routes',
		name: 'routes',
		type: 'json',
		default: '={{ [] }}',
		description: 'Rows of your route table in any store: an event of a system starts a step. Columns: event, or source/collection plus state/status; step (custom ID); action (run, or decide/card).',
		displayOptions: show(['checkChain']),
	},
	{
		displayName: 'Options',
		name: 'chainOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show(['checkChain']),
		options: [
			{
				displayName: 'Language',
				name: 'language',
				type: 'options',
				options: [
					{ name: 'English', value: 'en' },
					{ name: 'German', value: 'de' },
				],
				default: 'en',
				description: 'Language of the messages and the report',
			},
			{
				displayName: 'Max Steps',
				name: 'maxSteps',
				type: 'number',
				default: 200,
				typeOptions: { minValue: 1, maxValue: 1000 },
				description: 'Per value stream',
			},
			{
				displayName: 'Only Changes',
				name: 'onlyChanges',
				type: 'boolean',
				default: false,
				description: 'Whether to return only value streams whose gaps differ from the last run of this node (new gaps, other gaps, or none any more), so a daily report does not repeat itself',
			},
			{
				displayName: 'Scheduler Covers Frequency',
				name: 'schedulerCoversFrequency',
				type: 'boolean',
				default: true,
				description: 'Whether a generic scheduler starts every step with a frequency',
			},
		],
	},

	// ---------------------------------------------------------------- propose
	{
		displayName: 'Change',
		name: 'change',
		type: 'json',
		default: '={{ $json }}',
		required: true,
		description: 'One change from Detect Changes',
		displayOptions: show(['propose']),
	},
	{
		displayName: 'Allowed Node Types',
		name: 'nodeTypes',
		type: 'string',
		typeOptions: { rows: 4 },
		default: DEFAULT_NODE_TYPES.join(', '),
		description: 'Comma-separated n8n node types a proposal may use. Anything else is refused.',
		displayOptions: show(['propose']),
	},
	{
		displayName: 'Extra Rules',
		name: 'extraRules',
		type: 'string',
		typeOptions: { rows: 4 },
		default: '',
		description: 'One rule per line, e.g. which systems and collections exist',
		displayOptions: show(['propose']),
	},
	{
		displayName: 'Attempts',
		name: 'maxAttempts',
		type: 'number',
		default: 2,
		typeOptions: { minValue: 1, maxValue: 5 },
		description: 'How often the model may answer again after its answer failed the check',
		displayOptions: show(['propose']),
	},
	{
		displayName: 'Options',
		name: 'proposeOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show(['propose']),
		options: [
			{
				displayName: 'Autonomy Policy Prefix',
				name: 'autonomyPrefix',
				type: 'string',
				default: AUTONOMY_PREFIX,
				description: 'Custom ID prefix of the policies that set the autonomy level of a value stream in roleALPHA (prefix + 1 to 4). Empty: nothing is ever applied without asking.',
			},
			{
				displayName: 'Internal Hosts',
				name: 'internalHosts',
				type: 'string',
				default: '',
				placeholder: 'n8n.example.com, crm-db, helpdesk-*',
				description: 'Comma-separated hosts only this installation reaches: the public host of this n8n and containers behind it (* as wildcard). No proposal may call them. Loopback and the host of the n8n API credential always count.',
			},
			{
				displayName: 'Max Changes Applied by Themselves',
				name: 'maxAutoChanges',
				type: 'number',
				default: DEFAULT_MAX_AUTO_PER_PASS,
				typeOptions: { minValue: 0, maxValue: 20 },
				description: 'Per run of this node. Further changes that would be allowed wait for approval.',
			},
			{
				displayName: 'Allow Code Nodes',
				name: 'allowCode',
				type: 'boolean',
				default: false,
				description: 'Whether a proposal may contain Code nodes. Each must pass the code check and its own tests, and needs N8N_BLOCK_ENV_ACCESS_IN_NODE to be on.',
			},
			{
				displayName: 'Own Step Prefixes',
				name: 'ownStepPrefixes',
				type: 'string',
				default: 'automation:',
				description: 'Comma-separated custom ID prefixes of the steps this builder runs itself; they never get a workflow',
			},
			{
				displayName: 'Runner Workflow',
				name: 'runnerWorkflow',
				type: 'string',
				default: '',
				placeholder: 'Agent: Runner',
				description: 'Name or ID of the workflow that runs an agent on a step. Needed for templates; the model also learns its inputs from it.',
			},
			{
				displayName: 'Scheduler Covers Frequency',
				name: 'schedulerCoversFrequency',
				type: 'boolean',
				default: true,
				description: 'Whether a generic scheduler starts every step by its frequency, so a step with a frequency needs no workflow of its own',
			},
		],
	},

	// ---------------------------------------------------------------- drafts
	{
		displayName: 'Proposal',
		name: 'proposal',
		type: 'json',
		default: '={{ $json }}',
		required: true,
		description: 'The output of Propose',
		displayOptions: show(['createDraft']),
	},
	{
		displayName: 'Apply When Allowed',
		name: 'applyWhenAllowed',
		type: 'boolean',
		default: false,
		description: 'Whether to apply the draft at once when the autonomy level in roleALPHA allows its class (autoApply from Propose). It leaves an undo record. Code and credentials still to be set always wait for approval.',
		displayOptions: show(['createDraft']),
	},
	{
		displayName: 'Draft ID',
		name: 'draftId',
		type: 'string',
		default: '',
		required: true,
		displayOptions: show(['readDraft', 'applyDraft', 'discardDraft', 'issueTokens']),
	},
	{
		displayName: 'Content Hash',
		name: 'contentHash',
		type: 'string',
		default: '={{ $json.contentHash }}',
		required: true,
		description: 'The contentHash from Create Draft; the token is valid only for exactly this content',
		displayOptions: show(['issueTokens']),
	},
	{
		displayName: 'Approver',
		name: 'approver',
		type: 'string',
		default: '={{ $json.email }}',
		required: true,
		placeholder: 'name@example.com',
		description: 'The person the links are for. Whether they may decide is checked again when they use the link.',
		displayOptions: show(['issueTokens']),
	},
	{
		displayName: 'Changes',
		name: 'entries',
		type: 'json',
		default: '={{ $json.drafts }}',
		required: true,
		description: 'The outputs of Create Draft of this run, as a list (e.g. from an Aggregate node)',
		displayOptions: show(['buildDigest']),
	},
	{
		displayName: 'Approver',
		name: 'digestApprover',
		type: 'string',
		default: '={{ $json.email }}',
		required: true,
		placeholder: 'name@example.com',
		description: 'The person the mail and its links are for. Whether they may decide is checked again when they use a link.',
		displayOptions: show(['buildDigest']),
	},
	{
		displayName: 'Approval URL',
		name: 'approvalUrl',
		type: 'string',
		default: '',
		required: true,
		placeholder: 'https://n8n.example.com/webhook/rolealpha-workflow-approval',
		description: 'The webhook of the approval workflow; the links add ?token=…',
		displayOptions: show(['buildDigest']),
	},
	{
		displayName: 'n8n URL',
		name: 'n8nUrl',
		type: 'string',
		default: '',
		placeholder: 'https://n8n.example.com',
		description: 'Optional: adds a link to each workflow and draft',
		displayOptions: show(['buildDigest']),
	},
	{
		displayName: 'Valid For (Hours)',
		name: 'validHours',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: 720 },
		default: 168,
		displayOptions: show(['issueTokens', 'buildDigest']),
	},
	{
		displayName: 'Undo ID',
		name: 'undoId',
		type: 'string',
		default: '',
		required: true,
		description: 'The undo record, e.g. the undoId of a verified undo token',
		displayOptions: show(['undo']),
	},
	{
		displayName: 'Applied Hash',
		name: 'appliedHash',
		type: 'string',
		default: '',
		required: true,
		description: 'The hash the workflow got at apply: the contentHash of a verified undo token',
		displayOptions: show(['undo']),
	},
	{
		displayName: 'Older Than (Hours)',
		name: 'olderThanHours',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: 8760 },
		default: 336,
		description: 'Undo records older than this are removed; keep it above the validity of the undo links',
		displayOptions: show(['pruneUndo']),
	},
	{
		displayName: 'Token',
		name: 'token',
		type: 'string',
		default: '',
		required: true,
		description: 'The token from the approval link',
		displayOptions: show(['verifyToken']),
	},
	{
		displayName: 'Approved Hash',
		name: 'approvedHash',
		type: 'string',
		default: '',
		required: true,
		description: 'The contentHash the approver saw: the contentHash of a verified approval token, or of a verified seal',
		displayOptions: show(['applyDraft']),
	},
	{
		displayName: 'Activate',
		name: 'activate',
		type: 'boolean',
		default: false,
		description: 'Whether to activate a new or inactive workflow after applying',
		displayOptions: show(['applyDraft']),
	},
	{
		displayName: 'Code Approved',
		name: 'codeApproved',
		type: 'boolean',
		default: false,
		description: 'Whether the approval was checked against the step that governs Code nodes. Without it a draft that changes Code nodes is refused.',
		displayOptions: show(['applyDraft']),
	},
];

function parseJsonParam(ctx: IExecuteFunctions, name: string, i: number): unknown {
	const value = ctx.getNodeParameter(name, i, '') as unknown;
	if (value === '' || value === null || value === undefined) return undefined;
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		throw new NodeOperationError(ctx.getNode(), `Parameter "${name}" is not valid JSON`, { itemIndex: i });
	}
}

function mcpClientFor(ctx: IExecuteFunctions, endpointUrl: string): McpClient {
	return new McpClient(async (body: unknown, headers: Record<string, string>): Promise<HttpReply> => {
		try {
			const res = (await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'mcpOAuth2Api', {
				method: 'POST',
				url: endpointUrl,
				headers,
				body: JSON.stringify(body),
				json: false,
				encoding: 'text',
				returnFullResponse: true,
			})) as { statusCode?: number; headers?: Record<string, string>; body?: unknown };
			const text = typeof res.body === 'string' ? res.body : res.body === undefined ? '' : JSON.stringify(res.body);
			return { status: res.statusCode ?? 200, headers: res.headers ?? {}, body: text };
		} catch (error) {
			const e = error as { httpCode?: string; message?: string; description?: string };
			return { status: Number(e.httpCode) || 500, headers: {}, body: String(e.description ?? e.message ?? 'request failed') };
		}
	});
}

function hostOf(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return '';
	}
}

async function n8nApiFor(ctx: IExecuteFunctions): Promise<N8nApi> {
	const creds = await ctx.getCredentials('n8nApi');
	const base = String(creds.baseUrl ?? '').replace(/\/+$/, '');
	if (!base) throw new NodeOperationError(ctx.getNode(), 'The n8n API credential has no base URL');
	return new N8nApi(async (method, path, body, qs) =>
		ctx.helpers.httpRequestWithAuthentication.call(ctx, 'n8nApi', {
			method,
			url: `${base}${path}`,
			...(body !== undefined ? { body } : {}),
			...(qs ? { qs } : {}),
			json: true,
		}),
	);
}

/** Text of a LangChain chat model answer. */
function answerText(res: unknown): string {
	const content = (res as { content?: unknown })?.content ?? res;
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : String((c as { text?: unknown })?.text ?? ''))).join('');
	return JSON.stringify(content ?? '');
}

function asChange(raw: unknown): EntityChange | null {
	const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	if (!['created', 'changed', 'removed'].includes(String(c.change)) || typeof c.uuid !== 'string') return null;
	const rels = Array.isArray(c.relationships) ? c.relationships : [];
	return {
		change: c.change as EntityChange['change'],
		uuid: c.uuid.toLowerCase(),
		entityType: String(c.entityType ?? ''),
		name: String(c.name ?? ''),
		customId: typeof c.customId === 'string' ? c.customId : null,
		changedAt: typeof c.changedAt === 'string' ? c.changedAt : null,
		relationships: rels
			.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
			.map((r) => ({
				type: String(r.type ?? ''),
				action: (['added', 'changed', 'removed'].includes(String(r.action)) ? r.action : 'changed') as 'added' | 'changed' | 'removed',
				otherUuid: typeof r.otherUuid === 'string' ? r.otherUuid.toLowerCase() : null,
				end: typeof r.end === 'string' ? r.end : null,
			})),
		workflows: Array.isArray(c.workflows) ? c.workflows.map(String) : [],
	};
}

/**
 * Keeps n8n workflows in line with roleALPHA: detects new and changed steps and bound entities,
 * lets a model propose what that means for the workflows, and applies the proposal only as an
 * approved draft.
 */
export class RoleAlphaWorkflowBuilder implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'roleALPHA Workflow Builder',
		name: 'roleAlphaWorkflowBuilder',
		icon: 'file:roleAlpha.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{ $parameter["operation"] }}',
		description: 'Let a model propose workflow changes when steps change in roleALPHA; apply them only after approval',
		defaults: { name: 'roleALPHA Workflow Builder' },
		inputs: `={{ ((operation) => operation === 'propose' ? ['main', { type: 'ai_languageModel', displayName: 'Model', required: true, maxConnections: 1 }] : ['main'])($parameter.operation) }}`,
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{ name: 'mcpOAuth2Api', required: true, displayOptions: show(MCP_OPS) },
			{ name: 'n8nApi', required: true, displayOptions: show(N8N_OPS) },
			{ name: 'approvalSealApi', required: true, displayOptions: show(TOKEN_OPS) },
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const out: INodeExecutionData[] = [];
		let client: McpClient | undefined;
		let graph: McpGraphSource | undefined;
		const organisationAt = (i: number) => String(this.getNodeParameter('organisation', i) ?? '').trim();
		const getClient = (i: number) => (client ??= mcpClientFor(this, this.getNodeParameter('endpointUrl', i) as string));
		const getGraph = (i: number) => (graph ??= new McpGraphSource(getClient(i), organisationAt(i)));
		const api = N8N_OPS.includes(operation) ? await n8nApiFor(this) : undefined;
		// The host of this n8n, as the API credential names it: its webhooks and API are internal.
		const apiHost = operation === 'propose' ? hostOf(String((await this.getCredentials('n8nApi')).baseUrl ?? '')) : '';
		const sealKey = TOKEN_OPS.includes(operation) ? String((await this.getCredentials('approvalSealApi')).key ?? '') : '';

		// One run is one look at the feed, whatever the input items.
		if (operation === 'detectChanges') {
			const opts = this.getNodeParameter('detectOptions', 0, {}) as IDataObject;
			const ignore = String(opts.ignoreRelationships ?? RUNTIME_RELATIONSHIPS.join(','))
				.split(',')
				.map((t) => t.trim())
				.filter(Boolean);
			const stored = this.getWorkflowStaticData('node') as FeedState & IDataObject;
			const given = String(opts.cursor ?? '').trim();
			const state: FeedState = given ? { cursor: given } : { cursor: stored.cursor, recheck: stored.recheck };
			const { workflows } = summarizeWorkflows(await api!.listWorkflows(MANAGED_TAG));
			const res = await detectChanges(getClient(0), organisationAt(0), state, {
				bound: boundEntities(workflows),
				watchTypes: (this.getNodeParameter('entityTypes', 0, []) as string[]).filter(Boolean),
				ignoreRelationships: ignore,
				skipOwn: opts.skipOwn === true,
				since: String(opts.since ?? '').trim() || undefined,
				maxPages: typeof opts.maxPages === 'number' ? opts.maxPages : 20,
			});
			// Kept only after the feed was read in full; a failed run leaves the old cursor.
			stored.cursor = res.state.cursor;
			if (res.state.recheck) stored.recheck = true;
			else delete stored.recheck;
			const { state: _state, ...json } = res;
			// Proposals that failed for a passing reason come back here until they got an answer.
			const retry = (this.getWorkflowStaticData('global') as { proposeRetry?: Record<string, RetryEntry> }).proposeRetry;
			const changes = withRetries(res.changes, retry);
			return [[{ json: { ...json, changes, retried: changes.length - res.changes.length, bound: workflows.filter((w) => !w.isDraft).length } as unknown as IDataObject }]];
		}

		if (operation === 'collectRunUsage') {
			const ref = String(this.getNodeParameter('usageRunner', 0, 'roleALPHA: Runner') ?? '').trim();
			const runner = (await api!.listWorkflows()).find((w) => w.id === ref || w.name === ref);
			if (!runner) throw new NodeOperationError(this.getNode(), `No workflow named or with the ID "${ref}"`);
			// Kept only after the run: a failed read counts the same executions again next time.
			const store = this.getWorkflowStaticData('node') as { usageCursor?: string };
			const res = await collectRunUsage(api!, await api!.get(runner.id!), store.usageCursor, { max: Number(this.getNodeParameter('usageMax', 0, 100)) || 100 });
			store.usageCursor = res.cursor;
			return [res.usage.map((u) => ({ json: u as unknown as IDataObject }))];
		}

		if (operation === 'pruneUndo') {
			const res = await pruneUndo(api!, Number(this.getNodeParameter('olderThanHours', 0, 336)) || 336);
			return [[{ json: res as unknown as IDataObject }]];
		}

		if (operation === 'checkChain') {
			const opts = this.getNodeParameter('chainOptions', 0, {}) as IDataObject;
			const language: Language = opts.language === 'de' ? 'de' : 'en';
			const g = getGraph(0);
			const wanted = String(this.getNodeParameter('valueStreams', 0, '') ?? '').split(',').map((v) => v.trim()).filter(Boolean);
			const changes = parseJsonParam(this, 'chainChanges', 0);
			const changed = (Array.isArray(changes) ? changes : (changes as { changes?: unknown[] } | undefined)?.changes ?? [])
				.map((c) => asChange(c))
				.filter((c): c is EntityChange => !!c && c.change !== 'removed' && /process|value creation/i.test(c.entityType))
				.map((c) => c.uuid);
			let notice: string | null = null;
			let roots: string[];
			if (wanted.length > 0) {
				roots = [];
				for (const v of wanted) {
					if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) roots.push(v.toLowerCase());
					else {
						const hit = await findStepByCustomId(g, v);
						if (!hit) throw new NodeOperationError(this.getNode(), `No value stream with custom ID "${v}"`);
						roots.push(hit.uuid);
					}
				}
			} else if (changes !== undefined) {
				roots = await valueStreamsOf(g, changed);
			} else {
				const listed = await listValueStreams(g);
				roots = listed.roots.map((r) => r.uuid);
				notice = listed.notice;
			}
			const raw = await api!.listWorkflows();
			const routes = normalizeRoutes(parseJsonParam(this, 'routes', 0));
			const checks: ChainCheck[] = [];
			for (const uuid of roots) {
				const stream = await getValueStream(g, uuid, { maxSteps: typeof opts.maxSteps === 'number' ? opts.maxSteps : 200 });
				checks.push(checkChain(stream, { routes, workflows: servingWorkflows(raw, stream.steps), schedulerCoversFrequency: opts.schedulerCoversFrequency !== false, language }));
			}
			if (checks.length === 0 && changes === undefined) {
				const message = language === 'de' ? 'In roleALPHA ist kein Wertstrom zu sehen.' : 'No value stream can be seen in roleALPHA.';
				const name = language === 'de' ? 'Kein Wertstrom' : 'No value stream';
				checks.push({ valueStream: { uuid: '-', name, customId: null, subtype: null }, ok: false, errors: 1, warnings: 0, steps: [], gaps: [{ code: 'no_steps', severity: 'error', stepUuid: null, stepName: null, message }], report: `❌ ${message}${notice ? `\n\n${notice}` : ''}` });
			}
			let out: Array<ChainCheck & { since?: string }> = checks;
			if (opts.onlyChanges === true) {
				// Replaced as a whole: n8n only notices a change of the static data itself.
				const store = this.getWorkflowStaticData('node') as { chainSeen?: Record<string, string> };
				const res = onlyChanged(checks, store.chainSeen ?? {});
				store.chainSeen = res.seen;
				out = res.changed.map((c) => ({ ...c.check, since: c.since }));
			}
			return [out.map((c) => ({ json: { ...c, ...(notice ? { notice } : {}) } as unknown as IDataObject }))];
		}

		if (operation === 'listWorkflows') {
			const { workflows, credentials } = summarizeWorkflows(await api!.listWorkflows(MANAGED_TAG));
			return [[{ json: { workflows, credentials, count: workflows.length } as unknown as IDataObject }]];
		}

		let managed: ReturnType<typeof summarizeWorkflows> | undefined;
		let allWorkflows: N8nWorkflow[] | undefined;
		const retryStore = this.getWorkflowStaticData('global') as { proposeRetry?: Record<string, RetryEntry> };
		const setRetry = (uuid: string, entry: RetryEntry | null) => {
			// Replaced as a whole: n8n only notices a change of the static data itself.
			const { [uuid]: _old, ...rest } = retryStore.proposeRetry ?? {};
			const next = entry ? { ...rest, [uuid]: entry } : rest;
			if (Object.keys(next).length > 0) retryStore.proposeRetry = next;
			else delete retryStore.proposeRetry;
		};
		for (let i = 0; i < items.length; i++) {
			try {
				if (operation === 'propose') {
					const change = asChange(parseJsonParam(this, 'change', i));
					if (!change) throw new NodeOperationError(this.getNode(), 'Change is not a change from Detect Changes', { itemIndex: i });
					const model = (await this.getInputConnectionData(NodeConnectionTypes.AiLanguageModel, 0)) as { invoke?: (messages: unknown) => Promise<unknown> } | undefined;
					if (!model || typeof model.invoke !== 'function') throw new NodeOperationError(this.getNode(), 'Attach a chat model to the Model input', { itemIndex: i });
					const nodeTypes = String(this.getNodeParameter('nodeTypes', i, '') ?? '')
						.split(',')
						.map((t) => t.trim())
						.filter(Boolean);
					const extraRules = String(this.getNodeParameter('extraRules', i, '') ?? '')
						.split(/\r?\n/)
						.map((r) => r.trim())
						.filter(Boolean);
					const options = this.getNodeParameter('proposeOptions', i, {}) as IDataObject;
					const ownPrefixes = String(options.ownStepPrefixes ?? 'automation:')
						.split(',')
						.map((p) => p.trim())
						.filter(Boolean);
					const attempts = Math.min(5, Math.max(1, Number(this.getNodeParameter('maxAttempts', i, 2)) || 2));
					try {
						managed ??= summarizeWorkflows(await api!.listWorkflows(MANAGED_TAG));
						allWorkflows ??= await api!.listWorkflows();
						const entity = await entityContext(getGraph(i), change);
						// The feed names no values; name and custom ID come from roleALPHA as it is now.
						if (change.change !== 'removed') {
							const d = await getGraph(i).details(change.uuid);
							change.name = d.name || change.name;
							change.customId = d.customId ?? change.customId;
							change.entityType = change.entityType || d.entityType;
						} else if (!change.name) {
							change.name = managed.workflows.find((w) => change.workflows.includes(w.id))?.name ?? '';
						}
						const mcp = this.getNode().credentials?.mcpOAuth2Api;
						const ctx: PlanContext = {
							change,
							entity,
							workflows: managed.workflows,
							affected: affectedWorkflows(change, entity, managed.workflows),
							credentials: [...managed.credentials, ...(mcp?.id && !managed.credentials.some((c) => c.type === 'mcpOAuth2Api') ? [{ id: mcp.id, name: mcp.name, type: 'mcpOAuth2Api' }] : [])],
							nodeTypes: nodeTypes.length ? nodeTypes : DEFAULT_NODE_TYPES,
							extraRules,
							others: summarizeOthers(allWorkflows, change.customId),
							runner: findRunner(allWorkflows, String(options.runnerWorkflow ?? '')),
							endpointUrl: String(this.getNodeParameter('endpointUrl', i) ?? ''),
							organisation: organisationAt(i),
							allowCode: options.allowCode === true,
							internalHosts: [apiHost, ...String(options.internalHosts ?? '').split(',').map((h) => h.trim()).filter(Boolean)].filter(Boolean),
							envBlocked: process.env.N8N_BLOCK_ENV_ACCESS_IN_NODE !== 'false',
						};
						const prefix = String(options.autonomyPrefix ?? AUTONOMY_PREFIX).trim();
						const workflows = managed.workflows;
						// The risk of the proposal and the autonomy level roleALPHA sets for what it touches.
						const assess = async (plan: PlanCheck) => {
							const risk = classifyRisk(plan);
							if (risk === null) return { risk: null, autonomy: null, autoApply: false, autoReason: 'Nothing to apply' };
							const autonomy: Autonomy =
								prefix === ''
									? { level: null, policy: null, appliesTo: null, reason: 'No autonomy policy prefix is set; every change waits for approval' }
									: await autonomyForAll(getGraph(i), autonomyEntities(plan, change, workflows), { prefix });
							return { risk, autonomy, ...decideAuto(risk, autonomy) };
						};
						const decided = triage(ctx, { ownPrefixes, schedulerCoversFrequency: options.schedulerCoversFrequency !== false });
						if (decided) {
							setRetry(change.uuid, null);
							out.push({ json: { ...decidedPlan(change, decided.reason), change, attempts: 0, decidedBy: 'rule', rule: decided.rule, risk: null, autoApply: false, autoReason: 'Nothing to apply' } as unknown as IDataObject, pairedItem: { item: i } });
							continue;
						}
						const ruled = ruleDeactivation(ctx);
						if (ruled) {
							setRetry(change.uuid, null);
							out.push({ json: { ...ruled.plan, change, attempts: 0, decidedBy: 'rule', rule: ruled.rule, ...(await assess(ruled.plan)) } as unknown as IDataObject, pairedItem: { item: i } });
							continue;
						}
						const input = buildPlanInput(ctx);
						const targets = new Map<string, N8nWorkflow>();
						const messages: Array<[string, string]> = [
							['system', `${input.systemMessage}\n\nJSON schema of the answer:\n${JSON.stringify(input.schema)}`],
							['human', input.prompt],
						];
						let check: PlanCheck | undefined;
						let n = 0;
						while (n < attempts) {
							n++;
							const text = answerText(await model.invoke(messages));
							// For an update, the loaded target keeps node IDs, credentials and webhooks of nodes that stay.
							const named = (parseAnswer(text) ?? {}) as { targetWorkflowId?: unknown };
							const targetId = typeof named.targetWorkflowId === 'string' ? named.targetWorkflowId.trim() : '';
							let existing: N8nWorkflow | null = null;
							if (targetId && managed.workflows.some((w) => w.id === targetId && !w.isDraft)) {
								if (!targets.has(targetId)) targets.set(targetId, await api!.get(targetId));
								existing = targets.get(targetId) ?? null;
							}
							check = checkPlan(ctx, text, existing);
							if (check.ok) break;
							messages.push(['ai', text], ['human', `Your answer failed the check:\n- ${check.problems.join('\n- ')}\nAnswer again with the complete JSON object.`]);
						}
						setRetry(change.uuid, null);
						out.push({ json: { ...(check as PlanCheck), change, attempts: n, decidedBy: 'model', ...(await assess(check as PlanCheck)) } as unknown as IDataObject, pairedItem: { item: i } });
					} catch (error) {
						// The model or roleALPHA was away. The cursor has moved on, so the change is kept to try again.
						const tries = (retryStore.proposeRetry?.[change.uuid]?.tries ?? 0) + 1;
						const again = tries < MAX_PROPOSE_TRIES;
						setRetry(change.uuid, again ? { change, tries } : null);
						const message = `Could not propose (try ${tries} of ${MAX_PROPOSE_TRIES}): ${(error as Error).message}`;
						out.push({ json: { ...decidedPlan(change, ''), ok: false, problems: [message], change, attempts: 0, decidedBy: 'failed', retry: again } as unknown as IDataObject, pairedItem: { item: i } });
					}
					continue;
				}

				if (operation === 'createDraft') {
					const p = (parseJsonParam(this, 'proposal', i) ?? {}) as PlanCheck & { change?: unknown };
					const change = asChange(p.change);
					if (!change || p.ok !== true || !['create', 'update', 'deactivate'].includes(p.action)) {
						throw new NodeOperationError(this.getNode(), 'Proposal is not a checked proposal with an action (output of Propose with ok = true)', { itemIndex: i });
					}
					const target = p.targetWorkflowId ? await api!.get(p.targetWorkflowId) : null;
					const draft = draftWorkflow(p, change, target);
					const created = await api!.create(draft);
					const draftId = String(created.id ?? '');
					await api!.setTags(draftId, [MANAGED_TAG, DRAFT_TAG]);
					const { hash } = draftHash(draft);
					// A newer draft replaces an older one for the same entity; the links of the older one find no draft.
					const replaced: string[] = [];
					for (const old of await api!.listWorkflows(DRAFT_TAG)) {
						if (old.id && old.id !== draftId && readBinding(old)?.draft?.entityUuid === p.entityUuid) {
							await api!.remove(old.id);
							replaced.push(old.id);
						}
					}
					const diff = p.action === 'deactivate' ? [`Deactivates workflow "${target?.name ?? p.targetWorkflowId}"`] : diffWorkflows(target, draft);
					const code = changedCode(draft, target);
					const q = p as PlanCheck & { autoApply?: unknown; risk?: unknown; autoReason?: unknown; autonomy?: { level?: unknown; reason?: unknown } | null };
					let outcome: IDataObject = { autoApply: q.autoApply === true, risk: typeof q.risk === 'string' ? q.risk : null, autoReason: String(q.autoReason ?? ''), applied: false };
					if (q.autoApply === true && this.getNodeParameter('applyWhenAllowed', i, false) === true) {
						// Decided again from the draft itself: what Propose said is not taken on trust.
						const level = [1, 2, 3, 4].includes(Number(q.autonomy?.level)) ? (Number(q.autonomy?.level) as AutonomyLevel) : null;
						const risk = classifyRisk({ ok: p.ok, action: p.action, template: p.template, code: code.map((c) => ({ node: c.node, tests: 0 })), missingCredentials: p.missingCredentials });
						const again = decideAuto(risk, { level, reason: String(q.autonomy?.reason ?? '') });
						if (!again.autoApply) outcome = { ...outcome, applyError: again.autoReason };
						else {
							try {
								const res = await applyDraft(api!, draftId, hash, { keepUndo: true });
								outcome = { ...outcome, applied: true, workflowId: res.workflowId, undoId: res.undoId ?? null, appliedHash: res.appliedHash ?? null, activated: false };
								if (res.action === 'create') {
									try {
										await api!.activate(res.workflowId);
										outcome.activated = true;
									} catch (error) {
										outcome.activateError = `Applied, but n8n did not activate it: ${(error as Error).message}`;
									}
								}
							} catch (error) {
								outcome = { ...outcome, applyError: (error as Error).message };
							}
						}
					}
					out.push({
						json: { draftId, draftName: draft.name, action: p.action, targetWorkflowId: p.targetWorkflowId, entityUuid: p.entityUuid, entityName: change.name, change: change.change, reason: p.reason, notes: p.notes ?? [], contentHash: hash, diff, codeChanged: code.length > 0, codeNodes: code.map((c) => c.node), reviewHtml: reviewHtml(diff, code), replacedDrafts: replaced, ...outcome },
						pairedItem: { item: i },
					});
					continue;
				}

				if (operation === 'readDraft') {
					const draftId = String(this.getNodeParameter('draftId', i)).trim();
					const draft = await api!.get(draftId);
					const { info, hash } = draftHash(draft);
					const target = info.targetWorkflowId ? await api!.get(info.targetWorkflowId) : null;
					const code = info.action === 'deactivate' ? [] : changedCode(draft, target);
					out.push({
						json: { draftId, action: info.action, targetWorkflowId: info.targetWorkflowId, entityUuid: info.entityUuid, reason: info.reason, contentHash: hash, diff: info.action === 'deactivate' ? [] : diffWorkflows(target, draft), codeChanged: code.length > 0, codeNodes: code.map((c) => c.node) },
						pairedItem: { item: i },
					});
					continue;
				}

				if (operation === 'applyDraft') {
					const res = await applyDraft(api!, String(this.getNodeParameter('draftId', i)).trim(), String(this.getNodeParameter('approvedHash', i)).trim(), { activate: this.getNodeParameter('activate', i, false) === true, codeApproved: this.getNodeParameter('codeApproved', i, false) === true });
					out.push({ json: res as unknown as IDataObject, pairedItem: { item: i } });
					continue;
				}

				if (operation === 'undo') {
					const res = await undoChange(api!, String(this.getNodeParameter('undoId', i)).trim(), String(this.getNodeParameter('appliedHash', i)).trim());
					out.push({ json: res as unknown as IDataObject, pairedItem: { item: i } });
					continue;
				}

				if (operation === 'buildDigest') {
					const raw = parseJsonParam(this, 'entries', i);
					const entries = (Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []) as DigestEntry[];
					const digest = buildDigest(entries, {
						approver: String(this.getNodeParameter('digestApprover', i)),
						approvalUrl: String(this.getNodeParameter('approvalUrl', i)),
						n8nUrl: String(this.getNodeParameter('n8nUrl', i, '') ?? ''),
						sealKey,
						validHours: this.getNodeParameter('validHours', i, 168) as number,
					});
					out.push({ json: { ...items[i].json, ...digest } as IDataObject, pairedItem: { item: i } });
					continue;
				}

				if (operation === 'discardDraft') {
					out.push({ json: await discardDraft(api!, String(this.getNodeParameter('draftId', i)).trim()), pairedItem: { item: i } });
					continue;
				}

				if (operation === 'issueTokens') {
					const input = {
						draftId: String(this.getNodeParameter('draftId', i)),
						contentHash: String(this.getNodeParameter('contentHash', i)),
						approver: String(this.getNodeParameter('approver', i)),
					};
					const validHours = this.getNodeParameter('validHours', i, 168) as number;
					const approve = issueToken(sealKey, { ...input, decision: 'approve' }, { validHours });
					const reject = issueToken(sealKey, { ...input, decision: 'reject' }, { validHours });
					out.push({ json: { ...items[i].json, approveToken: approve.token, rejectToken: reject.token, tokenExpiresAt: approve.expiresAt }, pairedItem: { item: i } });
					continue;
				}

				if (operation === 'verifyToken') {
					const check = verifyToken(sealKey, this.getNodeParameter('token', i, ''));
					if (!check.valid || !check.claims) throw new NodeOperationError(this.getNode(), `Approval link not valid: ${check.reason}`, { itemIndex: i });
					const { draftId, contentHash, approver, decision, exp } = check.claims;
					out.push({ json: { draftId, contentHash, approver, decision, expiresAt: new Date(exp * 1000).toISOString(), ...(decision === 'undo' ? { undoId: draftId } : {}) }, pairedItem: { item: i } });
					continue;
				}

				throw new NodeOperationError(this.getNode(), `Unknown operation ${operation}`, { itemIndex: i });
			} catch (error) {
				if (this.continueOnFail()) {
					out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				if (error instanceof NodeOperationError) throw error;
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}
		if (operation === 'propose') {
			// Known only now that every proposal of the run is in: the limits of the pass.
			const options = this.getNodeParameter('proposeOptions', 0, {}) as IDataObject;
			const max = typeof options.maxAutoChanges === 'number' ? options.maxAutoChanges : DEFAULT_MAX_AUTO_PER_PASS;
			const limited = limitPass(out.map((o) => o.json as unknown as Parameters<typeof limitPass>[0][number]), max);
			return [out.map((o, k) => ({ ...o, json: limited[k] as unknown as IDataObject }))];
		}
		return [out];
	}
}
