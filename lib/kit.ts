/**
 * The roleALPHA kit: the standard workflows of the package, set up in an n8n instance in one go.
 *
 * n8n runs no code of a community package at install, so the package cannot create workflows by
 * itself. Instead the Setup node takes the templates (the same files as in `examples/`), fills in
 * what belongs to this installation (organisation, endpoint, credentials, addresses, model) and
 * creates or updates them over the n8n API. Each kit workflow carries a note with its part, the
 * package version and the hash of what Setup wrote, so a second run knows what is its own,
 * updates it, and leaves alone what a person changed since.
 *
 * Nothing here knows a tenant or a system: every value comes from the Setup node.
 */

import followTemplate from '../examples/workflows-follow-the-organisation.json';
import approveTemplate from '../examples/approve-workflow-drafts.json';
import chainsTemplate from '../examples/check-the-chains.json';
import { contentHash, N8nApi, readBinding, type N8nConnections, type N8nNode, type N8nWorkflow } from './workflows';

export const KIT_TAG = 'rolealpha-kit';
export const KIT_NOTE = 'roleALPHA kit';
export const APPROVAL_PATH = 'rolealpha-workflow-approval';

/** In the order they are set up: Follow calls Check the chains and links to Approve. */
export const KIT_PARTS = ['chains', 'approve', 'follow'] as const;
export type KitPart = (typeof KIT_PARTS)[number];

const TEMPLATES: Record<KitPart, unknown> = { chains: chainsTemplate, approve: approveTemplate, follow: followTemplate };

export interface Credential {
	id: string;
	name: string;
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
	/** Credentials by type: mcpOAuth2Api, n8nApi, approvalSealApi, smtp, and the model's. */
	credentials: Record<string, Credential>;
	model: { provider: 'anthropic' | 'openai'; name: string };
	runnerWorkflow: string;
	internalHosts: string[];
	/** The data table with the routes for Check the chains; null: no route table. */
	routesTableId: string | null;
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
		position: [-220, -720],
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

export function approvalUrl(cfg: Pick<KitConfig, 'n8nUrl'>): string {
	return `${cfg.n8nUrl.replace(/\/+$/, '')}/webhook/${APPROVAL_PATH}`;
}

/**
 * A kit workflow, filled in for this installation. `refs` names workflows of the kit it calls
 * (Follow → Check the chains). Returns the credential types it needs and does not have.
 */
export function kitWorkflow(part: KitPart, cfg: KitConfig, refs: { chains?: string } = {}): { workflow: N8nWorkflow; missing: string[] } {
	const t = clone(TEMPLATES[part]) as N8nWorkflow;
	const wf: N8nWorkflow = { name: t.name, nodes: t.nodes.filter((n) => n.name !== KIT_NOTE), connections: t.connections ?? {}, settings: { executionOrder: 'v1' } };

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
	};
	for (const a of params(byName(wf, 'Settings')).assignments?.assignments ?? []) if (a.name in values) a.value = values[a.name];

	// The model: the provider chosen in Setup.
	const model = wf.nodes.find((n) => /lmChat/i.test(n.type));
	if (model) {
		if (cfg.model.provider === 'openai') {
			model.type = '@n8n/n8n-nodes-langchain.lmChatOpenAi';
			model.typeVersion = 1.2;
			model.parameters = { model: { __rl: true, mode: 'id', value: cfg.model.name }, options: {} };
			model.credentials = { openAiApi: { id: '', name: '' } };
			renameNode(wf, model, 'Model');
		} else {
			params(model).model = { __rl: true, mode: 'id', value: cfg.model.name };
			model.credentials = { anthropicApi: { id: '', name: '' } };
		}
	}

	if (part === 'follow') {
		const p = params(byName(wf, 'Propose'));
		p.proposeOptions = { ...(p.proposeOptions ?? {}), runnerWorkflow: cfg.runnerWorkflow, internalHosts: cfg.internalHosts.join(', ') };
		if (!cfg.runnerWorkflow) delete p.proposeOptions.runnerWorkflow;
		if (refs.chains) params(byName(wf, 'Check the chains')).workflowId.value = refs.chains;
		else {
			// Without Check the chains there is nothing to call after a change.
			wf.nodes = wf.nodes.filter((n) => n.name !== 'Any changes?' && n.name !== 'Check the chains');
			delete wf.connections['Any changes?'];
			const detect = wf.connections['Detect changes']?.main?.[0];
			if (detect) wf.connections['Detect changes'].main[0] = detect.filter((c) => c.node !== 'Any changes?');
		}
	}
	if (part === 'chains') {
		const cron = params(byName(wf, 'Every morning')).rule?.interval?.[0];
		if (cron) cron.expression = cfg.chainSchedule;
		if (cfg.routesTableId) params(byName(wf, 'Routes')).dataTableId.value = cfg.routesTableId;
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
	return { workflow: wf, missing: [...missing] };
}

function renameNode(wf: N8nWorkflow, node: N8nNode, to: string): void {
	const from = wf.nodes.find((n) => n === node)?.name;
	if (!from) return;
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
	/** A workflow of the same name that is not the kit's, to be taken over (Adopt Existing). */
	adopt?: string;
}

export interface PlanOptions {
	overwriteChanged?: boolean;
	adoptExisting?: boolean;
	/** Only these parts; default all. A part left out is not touched. */
	parts?: KitPart[];
}

/** Compares the kit with what the instance has; changes nothing. */
export function planKit(existing: N8nWorkflow[], cfg: KitConfig, opts: PlanOptions = {}): KitStep[] {
	const live = existing.filter((w) => (w as { isArchived?: boolean }).isArchived !== true);
	const steps: KitStep[] = [];
	for (const part of KIT_PARTS.filter((p) => !opts.parts || opts.parts.length === 0 || opts.parts.includes(p))) {
		const own = live.find((w) => readKit(w)?.part === part);
		const ref = part === 'follow' ? { chains: live.find((w) => readKit(w)?.part === 'chains')?.id ?? '(new)' } : {};
		const { workflow, missing } = kitWorkflow(part, cfg, ref);
		const base = { part, name: workflow.name, missingCredentials: missing };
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

/** Sets the kit up: creates, updates or leaves each workflow, then activates it. */
export async function applyKit(api: N8nApi, cfg: KitConfig, opts: ApplyOptions = {}): Promise<KitResult[]> {
	const existing = await api.listWorkflows();
	const plan = planKit(existing, cfg, opts);
	// Follow calls Check the chains also when only Follow is set up now.
	const ids: { chains?: string } = { chains: existing.find((w) => readKit(w)?.part === 'chains')?.id ?? undefined };
	const results: KitResult[] = [];
	for (const step of plan) {
		const current = step.workflowId ? existing.find((w) => w.id === step.workflowId) : undefined;
		if (step.action === 'conflict' || step.action === 'keep_changed') {
			if (step.part === 'chains' && step.action === 'keep_changed') ids.chains = step.workflowId ?? undefined;
			results.push({ ...step, active: current?.active === true, urls: [] });
			continue;
		}
		const { workflow } = kitWorkflow(step.part, cfg, ids);
		const info: KitInfo = { part: step.part, version: cfg.version, hash: kitHash(workflow) };
		let workflowId = step.workflowId;
		let backupId: string | undefined;
		if (step.action === 'unchanged') {
			workflowId = current?.id ?? null;
		} else {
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
		if (step.part === 'chains') ids.chains = workflowId ?? undefined;
		let active = current?.active === true;
		let activateError: string | undefined;
		if (opts.activate !== false && workflowId && !active) {
			try {
				await api.activate(workflowId);
				active = true;
			} catch (error) {
				activateError = (error as Error).message;
			}
		}
		const urls = step.part === 'approve' ? [approvalUrl(cfg)] : [];
		results.push({ ...step, workflowId, active, urls, ...(backupId ? { backupId } : {}), ...(activateError ? { activateError } : {}) });
	}
	return results;
}
