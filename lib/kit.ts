/**
 * The roleALPHA kit: the standard workflows of the package, set up in an n8n instance in one go.
 *
 * n8n runs no code of a community package at install, so the package cannot create workflows by
 * itself. Instead the Setup node takes the templates (the same files as in `examples/`), fills in
 * what belongs to this installation (organisation, endpoint, credentials, tables, addresses, model,
 * the organisation's own agent tools) and creates or updates them over the n8n API, together with
 * the data tables they need. Each kit workflow carries a note with its part, the package version
 * and the hash of what Setup wrote, so a second run knows what is its own, updates it, and leaves
 * alone what a person changed since.
 *
 * Nothing here knows a tenant or a system: every value comes from the Setup node.
 */

import readTemplate from '../examples/tool-rolealpha-read.json';
import draftTemplate from '../examples/tool-rolealpha-draft.json';
import rememberTemplate from '../examples/tool-remember.json';
import runnerTemplate from '../examples/agent-runner.json';
import schedulerTemplate from '../examples/agent-scheduler.json';
import routerTemplate from '../examples/event-router.json';
import housekeepingTemplate from '../examples/housekeeping.json';
import usageTemplate from '../examples/usage.json';
import chainsTemplate from '../examples/check-the-chains.json';
import approveTemplate from '../examples/approve-workflow-drafts.json';
import followTemplate from '../examples/workflows-follow-the-organisation.json';
import { randomBytes } from 'crypto';
import { contentHash, N8nApi, readBinding, type N8nConnections, type N8nNode, type N8nWorkflow } from './workflows';

export const KIT_TAG = 'rolealpha-kit';
export const KIT_NOTE = 'roleALPHA kit';
export const APPROVAL_PATH = 'rolealpha-workflow-approval';
export const EVENT_PATH = 'rolealpha-event';
/** The header systems send to the event router. */
export const EVENT_HEADER = 'X-RoleAlpha-Key';

/** In the order they are set up: a workflow comes after those it calls. */
export const KIT_PARTS = ['read', 'draft', 'remember', 'runner', 'scheduler', 'router', 'housekeeping', 'usage', 'chains', 'approve', 'follow'] as const;
export type KitPart = (typeof KIT_PARTS)[number];

const TEMPLATES: Record<KitPart, N8nWorkflow> = {
	read: readTemplate as unknown as N8nWorkflow,
	draft: draftTemplate as unknown as N8nWorkflow,
	remember: rememberTemplate as unknown as N8nWorkflow,
	runner: runnerTemplate as unknown as N8nWorkflow,
	scheduler: schedulerTemplate as unknown as N8nWorkflow,
	router: routerTemplate as unknown as N8nWorkflow,
	housekeeping: housekeepingTemplate as unknown as N8nWorkflow,
	usage: usageTemplate as unknown as N8nWorkflow,
	chains: chainsTemplate as unknown as N8nWorkflow,
	approve: approveTemplate as unknown as N8nWorkflow,
	follow: followTemplate as unknown as N8nWorkflow,
};

/** The name of each kit workflow; other kit workflows call it by this name. */
export const KIT_NAMES = Object.fromEntries(KIT_PARTS.map((p) => [p, TEMPLATES[p].name])) as Record<KitPart, string>;

/** The data tables of the kit, with their columns. Setup creates those the chosen parts need. */
type Column = { name: string; type: 'string' | 'number' | 'boolean' | 'date' };
const text = (...names: string[]): Column[] => names.map((name) => ({ name, type: 'string' }));
const num = (name: string): Column => ({ name, type: 'number' });

export const KIT_TABLES: Record<string, Column[]> = {
	'roleALPHA Waits': [...text('state', 'step_uuid', 'step_custom_id', 'agent_uuid', 'agent_name', 'roles', 'waits_for', 'reason', 'record_keys', 'event', 'run_id'), num('attempts'), ...text('progress', 'at')],
	'roleALPHA Settings': text('scope', 'target', 'key', 'value'),
	'roleALPHA Share Cache': text('key', 'answer', 'at'),
	'roleALPHA Last Runs': [...text('agent_uuid', 'step_uuid', 'last_run_at', 'execution_id'), num('failures'), ...text('failed_at', 'previous_run_at')],
	'roleALPHA Memory': text('role_uuid', 'step_uuid', 'record_keys', 'topic', 'fact', 'agent_uuid', 'run_id', 'at', 'expires_at'),
	'roleALPHA Routes': text('source', 'state', 'step', 'action'),
	'roleALPHA Knowledge': [...text('path', 'entity', 'uuid', 'name', 'content'), num('version')],
	'roleALPHA Prices': [...text('model'), num('input'), num('output'), num('cacheRead'), num('cacheWrite'), ...text('currency', 'asOf')],
};

export interface Credential {
	id: string;
	name: string;
}

/** A workflow of the organisation's own that the runner offers its agents as a tool. */
export interface AgentTool {
	id: string;
	name: string;
	description: string;
	/** The inputs it declares; the model fills those that are not context of the run. */
	inputs: string[];
}

export interface KitConfig {
	organisation: string;
	endpointUrl: string;
	/** Public base URL of this n8n, e.g. https://n8n.example.com; links in mails point there. */
	n8nUrl: string;
	mailFrom: string;
	governingStep: string;
	codeGoverningStep: string;
	language: 'en' | 'de';
	/** Time zone of the scheduler. */
	timeZone?: string;
	/** Credentials by type: mcpOAuth2Api, n8nApi, approvalSealApi, smtp, httpHeaderAuth, and the model's. */
	credentials: Record<string, Credential>;
	model: { provider: 'anthropic' | 'openai'; name: string };
	runnerWorkflow: string;
	internalHosts: string[];
	/** The data table with the routes for Check the chains; null: the kit's own, if there is one. */
	routesTableId: string | null;
	/** IDs of the kit's data tables by name, as Setup found or created them. */
	tables?: Record<string, string>;
	/** The organisation's own workflows the runner offers as tools. */
	agentTools?: AgentTool[];
	/**
	 * A workflow of the organisation's own that asks the people deciding on a step, e.g. with chat
	 * cards. Without one the event router asks them by mail.
	 */
	decisionWorkflow?: AgentTool | null;
	/** Cron of the daily chain check. */
	chainSchedule: string;
	version: string;
}

export interface KitInfo {
	part: KitPart;
	version: string;
	/** contentHash of the workflow as Setup wrote it, without this note. */
	hash: string;
}

// ---------------------------------------------------------------- the note

const KIT_LINE = /^rolealpha-kit:(\{.*\})\s*$/;

export function readKit(wf: Pick<N8nWorkflow, 'nodes'>): KitInfo | null {
	const note = (wf.nodes ?? []).find((n) => n.type === 'n8n-nodes-base.stickyNote' && n.name === KIT_NOTE);
	const lines = String((note?.parameters as { content?: unknown } | undefined)?.content ?? '').trimEnd().split(/\r?\n/);
	const m = KIT_LINE.exec(lines[lines.length - 1] ?? '');
	if (!m) return null;
	try {
		const k = JSON.parse(m[1]) as Partial<KitInfo>;
		if (!k.part || !(KIT_PARTS as readonly string[]).includes(k.part) || typeof k.hash !== 'string') return null;
		return { part: k.part, version: String(k.version ?? ''), hash: k.hash };
	} catch {
		return null;
	}
}

/** What the kit wrote, without its own note: the same nodes and connections hash the same. */
export function kitHash(wf: Pick<N8nWorkflow, 'nodes' | 'connections'>): string {
	return contentHash({ nodes: (wf.nodes ?? []).filter((n) => n.name !== KIT_NOTE), connections: wf.connections ?? {} });
}

function kitNote(info: KitInfo): N8nNode {
	return {
		name: KIT_NOTE,
		type: 'n8n-nodes-base.stickyNote',
		typeVersion: 1,
		position: [-220, -760],
		parameters: {
			content: [
				'## roleALPHA kit',
				`Set up by the **roleALPHA Setup** node, package ${info.version}. Run Setup again after an update of the package.`,
				'Changes made by hand are kept: Setup then leaves this workflow alone, unless *Overwrite Changed* is on.',
				'',
				`rolealpha-kit:${JSON.stringify(info)}`,
			].join('\n'),
			width: 420,
			height: 200,
			color: 5,
		},
	};
}

// ---------------------------------------------------------------- one workflow from its template

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const byName = (wf: N8nWorkflow, name: string) => wf.nodes.find((n) => n.name === name);
const params = (n: N8nNode | undefined) => (n?.parameters ?? {}) as Record<string, any>;
const KIT_WORKFLOW_NAMES = new Set(Object.values(KIT_NAMES));

export function approvalUrl(cfg: Pick<KitConfig, 'n8nUrl'>): string {
	return `${cfg.n8nUrl.replace(/\/+$/, '')}/webhook/${APPROVAL_PATH}`;
}

export function eventUrl(cfg: Pick<KitConfig, 'n8nUrl'>): string {
	return `${cfg.n8nUrl.replace(/\/+$/, '')}/webhook/${EVENT_PATH}`;
}

/** The kit tables a part reads or writes. */
export function tablesOf(part: KitPart): string[] {
	const out = new Set<string>();
	for (const n of TEMPLATES[part].nodes) {
		const name = params(n).dataTableId?.cachedResultName;
		if (typeof name === 'string' && KIT_TABLES[name]) out.add(name);
	}
	return [...out];
}

/** Context of the run a tool gets without asking the model. */
const RUN_CONTEXT: Record<string, string> = {
	agentUuid: "={{ $('Prepare').first().json.agentUuid }}",
	runId: '={{ $execution.id }}',
	organisation: "={{ $('Prepare').first().json.organisation }}",
	stepUuid: "={{ $('Get Step').first().json.step.uuid }}",
	stepCustomId: "={{ $('Get Step').first().json.step.customId || '' }}",
	recordKeys: "={{ $('Prepare').first().json.recordKeys }}",
	roleUuids: "={{ $('Check Agent').first().json.roleUuids.join(',') }}",
};

function toolNodeName(name: string, taken: Set<string>): string {
	const base = name.toLowerCase().replace(/^[^a-z0-9]*(agent|tool|rolealpha)\s*:\s*/i, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'tool';
	let n = base;
	for (let i = 2; taken.has(n); i++) n = `${base}_${i}`;
	taken.add(n);
	return n;
}

/** The organisation's own tools, attached to the agent of the runner. */
function addAgentTools(wf: N8nWorkflow, tools: AgentTool[]): void {
	const agent = byName(wf, 'Agent');
	if (!agent || tools.length === 0) return;
	const taken = new Set(wf.nodes.map((n) => n.name));
	tools.forEach((t, i) => {
		const name = toolNodeName(t.name, taken);
		const value = Object.fromEntries(t.inputs.map((input) => [input, RUN_CONTEXT[input] ?? `={{ $fromAI('${input.replace(/'/g, '')}', '', 'string') }}`]));
		wf.nodes.push({
			name,
			type: '@n8n/n8n-nodes-langchain.toolWorkflow',
			typeVersion: 2.2,
			position: [agent.position[0] + 220 * (i + 4), agent.position[1] + 260],
			parameters: {
				description: (t.description || `Workflow "${t.name}" of your organisation.`).slice(0, 1000),
				workflowId: { __rl: true, mode: 'id', value: t.id, cachedResultName: t.name },
				workflowInputs: {
					mappingMode: 'defineBelow',
					value,
					matchingColumns: [],
					schema: t.inputs.map((input) => ({ id: input, displayName: input, required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true })),
					attemptToConvertTypes: false,
					convertFieldsToString: false,
				},
			},
		});
		wf.connections[name] = { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] };
	});
}

/** What a decision workflow can get, by the name of its input. */
const DECISION_CONTEXT: Record<string, string> = {
	stepCustomId: "={{ $('Matching Steps').item.json.stepCustomId }}",
	stepUuid: '={{ $json.stepUuid }}',
	event: "={{ $('Normalize Event').first().json.event }}",
	source: "={{ $('Normalize Event').first().json.source }}",
	state: "={{ $('Normalize Event').first().json.state }}",
	keys: "={{ ($('Normalize Event').first().json.keys || []).join(',') }}",
	deciders: '={{ JSON.stringify(($json.roles || []).map(r => ({ role: r.name, roleUuid: r.uuid, persons: ((r.holders || {}).persons || []).map(p => ({ name: p.name, email: p.email })) }))) }}',
	basis: '={{ $json.basis }}',
	organisation: "={{ $('Settings').first().json.organisation }}",
	language: "={{ $('Settings').first().json.language }}",
};

/** Decisions go to the organisation's own workflow (e.g. chat cards) instead of a mail. */
function handOverDecisions(wf: N8nWorkflow, target: AgentTool): void {
	const MAIL = ['Deciding Roles', 'Persons', 'Has an Address?', 'Ask to Decide'];
	const who = byName(wf, 'Who Decides');
	if (!who) return;
	wf.nodes = wf.nodes.filter((n) => !MAIL.includes(n.name));
	for (const name of MAIL) delete wf.connections[name];
	wf.nodes.push({
		name: 'Hand Over Decision',
		type: 'n8n-nodes-base.executeWorkflow',
		typeVersion: 1.3,
		position: [who.position[0] + 220, who.position[1]],
		parameters: {
			mode: 'each',
			source: 'database',
			workflowId: { __rl: true, mode: 'id', value: target.id, cachedResultName: target.name },
			workflowInputs: {
				mappingMode: 'defineBelow',
				value: Object.fromEntries(target.inputs.map((input) => [input, DECISION_CONTEXT[input] ?? ''])),
				matchingColumns: [],
				schema: target.inputs.map((input) => ({ id: input, displayName: input, required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true })),
				attemptToConvertTypes: false,
				convertFieldsToString: true,
			},
			options: { waitForSubWorkflow: false },
		},
	});
	wf.connections['Who Decides'] = { main: [[{ node: 'Hand Over Decision', type: 'main', index: 0 }]] };
}

export interface KitWorkflow {
	workflow: N8nWorkflow;
	/** Credential types the workflow needs and Setup was not given. */
	missing: string[];
	/** Kit tables it needs and that do not exist. */
	missingTables: string[];
	/** Kit workflows it calls and that are not set up. */
	missingWorkflows: string[];
}

/**
 * A kit workflow, filled in for this installation. `refs` are the IDs of the kit workflows by
 * name, for the workflows it calls.
 */
export function kitWorkflow(part: KitPart, cfg: KitConfig, refs: Record<string, string> = {}): KitWorkflow {
	const t = clone(TEMPLATES[part]);
	const wf: N8nWorkflow = { name: t.name, nodes: t.nodes.filter((n) => n.name !== KIT_NOTE), connections: t.connections ?? {}, settings: { executionOrder: 'v1' } };
	const missingTables = new Set<string>();
	const missingWorkflows = new Set<string>();

	// Settings: the values of this installation.
	const values: Record<string, string> = {
		endpointUrl: cfg.endpointUrl,
		organisation: cfg.organisation,
		governingStep: cfg.governingStep,
		codeGoverningStep: cfg.codeGoverningStep,
		n8nUrl: cfg.n8nUrl.replace(/\/+$/, ''),
		approvalUrl: approvalUrl(cfg),
		mailFrom: cfg.mailFrom,
		language: cfg.language,
		...(cfg.timeZone ? { timeZone: cfg.timeZone } : {}),
	};
	for (const a of params(byName(wf, 'Settings')).assignments?.assignments ?? []) if (a.name in values) a.value = values[a.name];

	for (const n of [...wf.nodes]) {
		const p = params(n);
		// A read of an empty table still goes on: n8n would end the run there without a word.
		if (n.type === 'n8n-nodes-base.dataTable' && p.operation === 'get') (n as N8nNode & { alwaysOutputData?: boolean }).alwaysOutputData = true;
		// The roleALPHA endpoint, where a node names it plainly (an expression reads Settings).
		if (/rolealpha\.roleAlpha(WorkflowBuilder)?$/.test(n.type) && typeof p.endpointUrl === 'string' && !p.endpointUrl.startsWith('=')) p.endpointUrl = cfg.endpointUrl;
		// The kit's tables, by name.
		const table = p.dataTableId?.cachedResultName;
		if (typeof table === 'string' && KIT_TABLES[table]) {
			p.dataTableId.value = cfg.tables?.[table] ?? '';
			if (!p.dataTableId.value) missingTables.add(table);
		}
		// The kit workflows it calls, by name.
		const called = p.workflowId?.cachedResultName;
		if (typeof called === 'string' && KIT_WORKFLOW_NAMES.has(called) && !String(p.workflowId.value ?? '').startsWith('=')) {
			p.workflowId.value = refs[called] ?? '';
			if (!p.workflowId.value) missingWorkflows.add(called);
		}
	}

	// The model: the provider chosen in Setup.
	for (const model of wf.nodes.filter((n) => /lmChat/i.test(n.type))) {
		if (cfg.model.provider === 'openai') {
			model.type = '@n8n/n8n-nodes-langchain.lmChatOpenAi';
			model.typeVersion = 1.2;
			model.parameters = { model: { __rl: true, mode: 'id', value: cfg.model.name }, options: {} };
			model.credentials = { openAiApi: { id: '', name: '' } };
			renameNode(wf, model, model.name.replace(/^Claude/, 'Model'));
		} else {
			params(model).model = { __rl: true, mode: 'id', value: cfg.model.name };
			model.credentials = { anthropicApi: { id: '', name: '' } };
		}
	}

	if (part === 'runner') addAgentTools(wf, cfg.agentTools ?? []);
	if (part === 'router' && cfg.decisionWorkflow) handOverDecisions(wf, cfg.decisionWorkflow);
	if (part === 'follow') {
		const p = params(byName(wf, 'Propose'));
		const runner = cfg.runnerWorkflow || (refs[KIT_NAMES.runner] ? KIT_NAMES.runner : '');
		p.proposeOptions = { ...(p.proposeOptions ?? {}), runnerWorkflow: runner, internalHosts: cfg.internalHosts.join(', ') };
		if (!runner) delete p.proposeOptions.runnerWorkflow;
		if (missingWorkflows.has(KIT_NAMES.chains)) {
			// Without Check the chains there is nothing to call after a change.
			missingWorkflows.delete(KIT_NAMES.chains);
			wf.nodes = wf.nodes.filter((n) => n.name !== 'Any changes?' && n.name !== 'Check the chains');
			delete wf.connections['Any changes?'];
			const detect = wf.connections['Detect changes']?.main?.[0];
			if (detect) wf.connections['Detect changes'].main[0] = detect.filter((c) => c.node !== 'Any changes?');
		}
	}
	if (part === 'chains') {
		const cron = params(byName(wf, 'Every morning')).rule?.interval?.[0];
		if (cron) cron.expression = cfg.chainSchedule;
		const routes = cfg.routesTableId || cfg.tables?.['roleALPHA Routes'] || null;
		if (routes) params(byName(wf, 'Routes')).dataTableId.value = routes;
		else {
			// No route table: Settings leads straight to the check, which then knows no routes.
			wf.nodes = wf.nodes.filter((n) => n.name !== 'Routes');
			delete wf.connections.Routes;
			wf.connections.Settings = { main: [[{ node: 'Check chains', type: 'main', index: 0 }]] };
			params(byName(wf, 'Check chains')).routes = '={{ [] }}';
		}
	}

	// Credentials: by type, from Setup. What Setup has not got is named.
	const missing = new Set<string>();
	for (const n of wf.nodes) {
		for (const type of Object.keys(n.credentials ?? {})) {
			const c = cfg.credentials[type];
			if (c) (n.credentials as Record<string, Credential>)[type] = { id: c.id, name: c.name };
			else missing.add(type);
		}
	}
	return { workflow: wf, missing: [...missing], missingTables: [...missingTables], missingWorkflows: [...missingWorkflows] };
}

function renameNode(wf: N8nWorkflow, node: N8nNode, to: string): void {
	const from = node.name;
	if (from === to) return;
	const conns: N8nConnections = {};
	for (const [src, outs] of Object.entries(wf.connections)) {
		const fixed = Object.fromEntries(Object.entries(outs).map(([kind, groups]) => [kind, groups.map((g) => g.map((c) => (c.node === from ? { ...c, node: to } : c)))]));
		conns[src === from ? to : src] = fixed;
	}
	wf.connections = conns;
	node.name = to;
}

function webhookPaths(wf: Pick<N8nWorkflow, 'nodes'>): string[] {
	return (wf.nodes ?? []).filter((n) => n.type === 'n8n-nodes-base.webhook').map((n) => String(params(n).path ?? '')).filter(Boolean);
}

/** The inputs a workflow declares as a sub-workflow; empty when it takes whatever it gets. */
function declaredInputs(wf: Pick<N8nWorkflow, 'nodes'>): string[] {
	const trigger = (wf.nodes ?? []).find((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger');
	const values = params(trigger).workflowInputs?.values;
	return Array.isArray(values) ? values.map((v: { name?: unknown }) => String(v?.name ?? '')).filter(Boolean) : [];
}

/** The organisation's own tool workflows, by name or ID; what cannot be found is named. */
export function findAgentTools(raw: N8nWorkflow[], refs: string[]): { tools: AgentTool[]; notFound: string[] } {
	const tools: AgentTool[] = [];
	const notFound: string[] = [];
	for (const ref of refs.map((r) => r.trim()).filter(Boolean)) {
		const wf = raw.find((w) => (w as { isArchived?: boolean }).isArchived !== true && (w.id === ref || w.name === ref));
		if (!wf?.id) {
			notFound.push(ref);
			continue;
		}
		tools.push({ id: wf.id, name: wf.name, description: String((wf as { description?: unknown }).description ?? '').trim(), inputs: declaredInputs(wf) });
	}
	return { tools, notFound };
}

// ---------------------------------------------------------------- what Setup would do

export type KitAction = 'create' | 'update' | 'unchanged' | 'keep_changed' | 'conflict';

export interface KitStep {
	part: KitPart;
	name: string;
	action: KitAction;
	workflowId: string | null;
	reason: string;
	/** Credential types the workflow needs and Setup was not given. */
	missingCredentials: string[];
	/** Kit tables it needs that do not exist (a preview) or could not be made. */
	missingTables?: string[];
	/** Kit workflows it calls that are not set up. */
	missingWorkflows?: string[];
	/** A workflow of the same name that is not the kit's, to be taken over (Adopt Existing). */
	adopt?: string;
}

export interface PlanOptions {
	overwriteChanged?: boolean;
	adoptExisting?: boolean;
	/** Only these parts; default all. A part left out is not touched. */
	parts?: KitPart[];
}

const chosen = (opts: PlanOptions) => KIT_PARTS.filter((p) => !opts.parts || opts.parts.length === 0 || opts.parts.includes(p));

/** The IDs of the kit workflows that exist, by name; those Setup is about to create get a stand-in. */
function kitRefs(existing: N8nWorkflow[], creating: KitPart[]): Record<string, string> {
	const refs: Record<string, string> = {};
	for (const w of existing) {
		const k = readKit(w);
		if (k && w.id) refs[KIT_NAMES[k.part]] = w.id;
	}
	for (const p of creating) refs[KIT_NAMES[p]] ??= '(new)';
	return refs;
}

/** Compares the kit with what the instance has; changes nothing. */
export function planKit(existing: N8nWorkflow[], cfg: KitConfig, opts: PlanOptions = {}): KitStep[] {
	const live = existing.filter((w) => (w as { isArchived?: boolean }).isArchived !== true);
	const parts = chosen(opts);
	const refs = kitRefs(live, parts);
	const steps: KitStep[] = [];
	for (const part of parts) {
		const own = live.find((w) => readKit(w)?.part === part);
		const made = kitWorkflow(part, cfg, refs);
		const { workflow } = made;
		const base = {
			part,
			name: workflow.name,
			missingCredentials: made.missing,
			...(made.missingTables.length ? { missingTables: made.missingTables } : {}),
			...(made.missingWorkflows.length ? { missingWorkflows: made.missingWorkflows } : {}),
		};
		if (own) {
			const info = readKit(own) as KitInfo;
			const handEdited = kitHash(own) !== info.hash;
			if (handEdited && !opts.overwriteChanged) {
				steps.push({ ...base, action: 'keep_changed', workflowId: own.id ?? null, reason: 'Changed by hand since Setup wrote it; kept. Turn on Overwrite Changed to replace it (a backup is kept).' });
				continue;
			}
			const same = !handEdited && kitHash(workflow) === info.hash && info.version === cfg.version;
			steps.push({ ...base, action: same ? 'unchanged' : 'update', workflowId: own.id ?? null, reason: same ? 'As Setup would write it.' : handEdited ? 'Changed by hand; replaced, a backup is kept.' : `Updated to package ${cfg.version}.` });
			continue;
		}
		// Not the kit's yet. Another workflow of the same name, or on the same webhook path, stands in the way.
		const paths = webhookPaths(workflow);
		const sameName = live.find((w) => w.name.trim().toLowerCase() === workflow.name.toLowerCase() && !readKit(w));
		const samePath = live.find((w) => w.active && !readKit(w) && webhookPaths(w).some((p) => paths.includes(p)));
		const blocker = sameName ?? samePath;
		if (blocker && opts.adoptExisting) {
			steps.push({ ...base, action: 'update', workflowId: blocker.id ?? null, adopt: blocker.id ?? undefined, reason: `Takes over "${blocker.name}"; a backup is kept.` });
		} else if (blocker) {
			const why = sameName ? `a workflow of the same name exists ("${blocker.name}", ${blocker.id})` : `"${blocker.name}" (${blocker.id}) is active on the same webhook path`;
			steps.push({ ...base, action: 'conflict', workflowId: blocker.id ?? null, reason: `Not created: ${why}. Turn on Adopt Existing to take it over (a backup is kept), or rename or archive it.` });
		} else {
			steps.push({ ...base, action: 'create', workflowId: null, reason: 'New.' });
		}
	}
	return steps;
}

// ---------------------------------------------------------------- credentials Setup can make itself

/**
 * Credentials that hold nothing from outside: Setup makes them with random values when none is
 * picked, under a fixed name, and finds them again on the next run.
 */
export const KIT_CREDENTIALS: Record<string, { name: string; parts: KitPart[]; data: () => Record<string, string> }> = {
	approvalSealApi: { name: 'roleALPHA Approval Seal', parts: ['approve', 'follow'], data: () => ({ key: randomBytes(48).toString('base64url') }) },
	httpHeaderAuth: { name: 'roleALPHA Event Router', parts: ['router'], data: () => ({ name: EVENT_HEADER, value: randomBytes(32).toString('base64url') }) },
};

export interface CredentialStep {
	part: 'credential';
	name: string;
	type: string;
	action: 'picked' | 'exists' | 'create' | 'missing';
	credentialId: string | null;
	reason: string;
	/** Only when Setup just made the event router's key: what the systems send. Shown this once. */
	header?: { name: string; value: string };
}

/** The credentials Setup can make: the one picked on the node, else one of the fixed name, else a new one. */
export async function ensureCredentials(api: N8nApi, picked: Record<string, Credential>, opts: PlanOptions & { create?: boolean } = {}): Promise<{ credentials: Record<string, Credential>; steps: CredentialStep[] }> {
	const parts = chosen(opts);
	const credentials: Record<string, Credential> = {};
	const steps: CredentialStep[] = [];
	const wanted = Object.entries(KIT_CREDENTIALS).filter(([, k]) => k.parts.some((p) => parts.includes(p)));
	let have: Array<{ id: string; name: string; type: string }> | null = null;
	for (const [type, k] of wanted) {
		if (picked[type]) {
			steps.push({ part: 'credential', name: picked[type].name, type, action: 'picked', credentialId: picked[type].id, reason: 'Picked on the Setup node.' });
			continue;
		}
		if (have === null) {
			try {
				have = await api.listCredentials();
			} catch (error) {
				// An n8n whose API cannot list credentials: never make one blindly, it would be made again next time.
				steps.push({ part: 'credential', name: k.name, type, action: 'missing', credentialId: null, reason: `The n8n API cannot list credentials (${(error as Error).message}); pick one on the Setup node.` });
				continue;
			}
		}
		const found = have.find((c) => c.type === type && c.name === k.name);
		if (found) {
			credentials[type] = { id: found.id, name: found.name };
			steps.push({ part: 'credential', name: k.name, type, action: 'exists', credentialId: found.id, reason: 'Made by Setup before; used as it is.' });
		} else if (!opts.create) {
			steps.push({ part: 'credential', name: k.name, type, action: 'create', credentialId: null, reason: 'New, with a random value.' });
		} else {
			const data = k.data();
			const made = await api.createCredential(k.name, type, data);
			credentials[type] = { id: made.id, name: made.name };
			steps.push({
				part: 'credential',
				name: k.name,
				type,
				action: 'create',
				credentialId: made.id,
				reason: type === 'httpHeaderAuth' ? 'New. Every system that sends events sends this header; copy the value now, it is not shown again.' : 'New, with a random key nobody needs to know.',
				...(type === 'httpHeaderAuth' ? { header: { name: data.name, value: data.value } } : {}),
			});
		}
	}
	return { credentials, steps };
}

// ---------------------------------------------------------------- tables

export interface TableStep {
	part: 'table';
	name: string;
	action: 'create' | 'exists';
	tableId: string | null;
	reason: string;
}

/** The kit tables the chosen parts need: found by name, or created (not in a preview). */
export async function ensureTables(api: N8nApi, opts: PlanOptions & { create?: boolean } = {}): Promise<{ tables: Record<string, string>; steps: TableStep[] }> {
	const needed = [...new Set(chosen(opts).flatMap(tablesOf))];
	const tables: Record<string, string> = {};
	const steps: TableStep[] = [];
	if (needed.length === 0) return { tables, steps };
	const have = new Map((await api.listDataTables()).map((t) => [t.name, t.id]));
	for (const name of needed) {
		const found = have.get(name);
		if (found) {
			tables[name] = found;
			steps.push({ part: 'table', name, action: 'exists', tableId: found, reason: 'Kept as it is.' });
		} else if (opts.create) {
			const made = await api.createDataTable(name, KIT_TABLES[name]);
			tables[name] = made.id;
			steps.push({ part: 'table', name, action: 'create', tableId: made.id, reason: 'New.' });
		} else {
			steps.push({ part: 'table', name, action: 'create', tableId: null, reason: 'New.' });
		}
	}
	return { tables, steps };
}

// ---------------------------------------------------------------- doing it

export interface KitResult extends KitStep {
	active: boolean;
	activateError?: string;
	backupId?: string;
	/** Addresses people or other systems call. */
	urls: string[];
}

export interface ApplyOptions extends PlanOptions {
	activate?: boolean;
}

/** Settings the n8n API takes back; anything else it may refuse. */
const SETTINGS = ['timezone', 'errorWorkflow', 'callerPolicy', 'saveDataErrorExecution', 'saveDataSuccessExecution', 'saveManualExecutions', 'saveExecutionProgress', 'executionTimeout'];
function keptSettings(settings: Record<string, unknown> | undefined): Record<string, unknown> {
	return { ...Object.fromEntries(Object.entries(settings ?? {}).filter(([k]) => SETTINGS.includes(k))), executionOrder: 'v1' };
}

/** An inactive copy of a workflow before Setup replaces it; never managed, never part of the kit. */
async function backup(api: N8nApi, wf: N8nWorkflow): Promise<string> {
	const nodes = wf.nodes
		.filter((n) => n.name !== KIT_NOTE)
		.map((n) => (n.type === 'n8n-nodes-base.stickyNote' && n.name === 'roleALPHA binding' ? { ...n, name: 'roleALPHA binding (before)' } : n))
		// A copy must not compete for the webhook paths of the original.
		.map((n) => (n.type === 'n8n-nodes-base.webhook' ? { ...n, disabled: true, webhookId: undefined } : n));
	const made = await api.create({ name: `Backup: ${wf.name}`.slice(0, 128), nodes, connections: wf.connections, settings: keptSettings(wf.settings) });
	return String(made.id ?? '');
}

/**
 * A workflow that only other workflows start (its one trigger is an Execute Workflow Trigger).
 * n8n runs a tool workflow only when it is active, and activating it starts nothing by itself.
 */
export function isSubWorkflow(wf: Pick<N8nWorkflow, 'nodes'>): boolean {
	const triggers = (wf.nodes ?? []).filter((n) => /trigger$/i.test(n.type) || n.type === 'n8n-nodes-base.webhook');
	return triggers.length > 0 && triggers.every((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger');
}

function urlsOf(part: KitPart, cfg: KitConfig): string[] {
	if (part === 'approve') return [approvalUrl(cfg)];
	if (part === 'router') return [eventUrl(cfg)];
	return [];
}

/** Sets the kit workflows up: creates, updates or leaves each, then activates it. Tables come from cfg.tables. */
export async function applyKit(api: N8nApi, cfg: KitConfig, opts: ApplyOptions = {}): Promise<KitResult[]> {
	const existing = await api.listWorkflows();
	const plan = planKit(existing, cfg, opts);
	// Calls go to the kit workflows that exist; those made now are filled in as they are made.
	const refs = kitRefs(existing, []);
	const results: KitResult[] = [];
	for (const step of plan) {
		const current = step.workflowId ? existing.find((w) => w.id === step.workflowId) : undefined;
		if (step.action === 'conflict' || step.action === 'keep_changed') {
			if (step.action === 'keep_changed' && step.workflowId) refs[KIT_NAMES[step.part]] = step.workflowId;
			results.push({ ...step, active: current?.active === true, urls: [] });
			continue;
		}
		const made = kitWorkflow(step.part, cfg, refs);
		const { workflow } = made;
		const info: KitInfo = { part: step.part, version: cfg.version, hash: kitHash(workflow) };
		let workflowId = step.workflowId;
		let backupId: string | undefined;
		// Unchanged only if it still is with the IDs as they are now (a workflow it calls may have been made anew).
		const unchanged = step.action === 'unchanged' && current !== undefined && readKit(current)?.hash === info.hash;
		let action = step.action;
		if (unchanged) {
			workflowId = current?.id ?? null;
		} else {
			if (action === 'unchanged') action = 'update';
			// Node IDs and webhook IDs of nodes that stay are kept, so addresses and history stay.
			const was = new Map((current?.nodes ?? []).map((n) => [n.name, n]));
			const nodes = workflow.nodes.map((n) => ({ ...n, id: was.get(n.name)?.id ?? n.id, ...(n.webhookId || was.get(n.name)?.webhookId ? { webhookId: was.get(n.name)?.webhookId ?? n.webhookId } : {}) }));
			const body: N8nWorkflow = { name: workflow.name, nodes: [...nodes, kitNote(info)], connections: workflow.connections, settings: keptSettings(current?.settings) };
			if (current && step.adopt && readBinding(current)) throw new Error(`"${current.name}" is managed by the Workflow Builder; Setup does not take it over`);
			if (current && (step.adopt || kitHash(current) !== readKit(current)?.hash)) backupId = await backup(api, current);
			if (current?.id) {
				await api.update(current.id, body);
				workflowId = current.id;
			} else {
				workflowId = String((await api.create(body)).id ?? '');
			}
			await api.setTags(workflowId, [KIT_TAG]);
		}
		if (workflowId) refs[KIT_NAMES[step.part]] = workflowId;
		let active = current?.active === true;
		let activateError: string | undefined;
		// Activate applies to workflows that start by themselves; sub-workflows are always active.
		if ((opts.activate !== false || isSubWorkflow(workflow)) && workflowId && !active) {
			try {
				await api.activate(workflowId);
				active = true;
			} catch (error) {
				activateError = (error as Error).message;
			}
		}
		const missing = { missingCredentials: made.missing, ...(made.missingTables.length ? { missingTables: made.missingTables } : { missingTables: undefined }), ...(made.missingWorkflows.length ? { missingWorkflows: made.missingWorkflows } : { missingWorkflows: undefined }) };
		results.push(JSON.parse(JSON.stringify({ ...step, ...missing, action, workflowId, active, urls: urlsOf(step.part, cfg), ...(backupId ? { backupId } : {}), ...(activateError ? { activateError } : {}) })) as KitResult);
	}
	return results;
}

/** Credentials and tables first, then the workflows. A preview changes nothing. */
export async function setUpKit(api: N8nApi, cfg: KitConfig, opts: ApplyOptions & { preview?: boolean } = {}): Promise<Array<CredentialStep | TableStep | KitStep | KitResult>> {
	const creds = await ensureCredentials(api, cfg.credentials, { ...opts, create: !opts.preview });
	const { tables, steps } = await ensureTables(api, { ...opts, create: !opts.preview });
	const full: KitConfig = { ...cfg, credentials: { ...creds.credentials, ...cfg.credentials }, tables: { ...tables, ...(cfg.tables ?? {}) } };
	if (opts.preview) {
		const plan = planKit(await api.listWorkflows(), full, opts);
		// Tables and credentials a preview would create are not missing.
		const coming = new Set(steps.filter((s) => s.action === 'create').map((s) => s.name));
		const makes = new Set(creds.steps.filter((s) => s.action === 'create').map((s) => s.type));
		const left = (list: string[] | undefined, gone: Set<string>) => (list && list.filter((x) => !gone.has(x)).length ? list.filter((x) => !gone.has(x)) : undefined);
		return [...creds.steps, ...steps, ...plan.map((p) => JSON.parse(JSON.stringify({ ...p, missingCredentials: left(p.missingCredentials, makes) ?? [], missingTables: left(p.missingTables, coming) })) as KitStep)];
	}
	return [...creds.steps, ...steps, ...(await applyKit(api, full, opts))];
}
