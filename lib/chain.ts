/**
 * The chain of a value stream, and whether n8n can run all of it.
 *
 * A value stream in roleALPHA is a tree of steps (HAS_SUBPROCESS) in an order (DEPENDS_ON). For
 * every step the chain needs four things: something that starts it (entry), someone who does it
 * (executor), the end it leaves, and the step that comes next. roleALPHA holds who and in which
 * order; what starts a step lives in n8n: a frequency the scheduler covers, a route from an event
 * of a system to the step, a workflow bound to it. The check compares the two and names every
 * gap per step, without a model and the same way every time.
 *
 * Nothing here knows a system or a tenant. A system is an EA application the step is
 * SUPPORTED_BY; an event is `<object>:<state>` in whatever notation the tenant uses; routes come
 * from any store. Directus, Odoo, Zammad or a mailbox are all the same to the check.
 */

import { createHash } from 'crypto';
import { getRoleHolders, toStepSummary, type EntityRef, type GraphSource, type Relationship } from './graph';
import { SCHEDULED_FREQUENCIES } from './schedule';
import { namesCustomId, readBinding, readUndo, type N8nWorkflow } from './workflows';

// ---------------------------------------------------------------- the chain in roleALPHA

export interface ChainHolder {
	uuid: string;
	name: string;
	kind: 'agent' | 'person';
	/** An agent that is active; a person with an address. */
	available: boolean;
}

export interface ChainRole {
	uuid: string;
	name: string;
	holders: ChainHolder[];
}

export interface ChainEdge {
	uuid: string;
	name: string;
	/** For an edge out of a gate: the outcome it stands for (DEPENDS_ON.ausgang). */
	outcome: string | null;
}

export interface ChainSystem {
	uuid: string;
	name: string;
	/** The event of this system that starts the step (SUPPORTED_BY.eingang), if modelled. */
	entry: string | null;
	/** What the step leaves in this system when done (SUPPORTED_BY.ausgang), if modelled. */
	exit: string | null;
}

export interface ChainStep {
	uuid: string;
	name: string;
	customId: string | null;
	subtype: string | null;
	status: string | null;
	frequency: string | null;
	parentUuid: string | null;
	depth: number;
	isGate: boolean;
	isGrouping: boolean;
	retired: boolean;
	predecessors: ChainEdge[];
	successors: ChainEdge[];
	responsible: ChainRole[];
	deciding: ChainRole[];
	systems: ChainSystem[];
}

export interface ValueStream {
	root: { uuid: string; name: string; customId: string | null; subtype: string | null };
	steps: ChainStep[];
	/** More steps than the limit; the rest was not read. */
	truncated: boolean;
}

const RETIRED = /^(archived|retired|inactive|archiviert)$/i;
const isPerson = (t: string | undefined) => /person/i.test(t ?? '');

function edgesOf(rels: Relationship[], type: string, direction: Relationship['direction']): Relationship[] {
	const seen = new Set<string>();
	return rels.filter((r) => {
		if (r.type !== type || r.direction !== direction || seen.has(r.uuid)) return false;
		seen.add(r.uuid);
		return true;
	});
}

function text(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

async function rolesWithHolders(src: GraphSource, roles: EntityRef[]): Promise<ChainRole[]> {
	const out: ChainRole[] = [];
	for (const r of roles) {
		const h = await getRoleHolders(src, r.uuid);
		out.push({
			uuid: r.uuid,
			name: r.name,
			holders: [
				...h.agents.map((a) => ({ uuid: a.uuid, name: a.name, kind: 'agent' as const, available: String(a.status ?? '').toLowerCase() === 'active' })),
				...h.persons.map((p) => ({ uuid: p.uuid, name: p.name, kind: 'person' as const, available: !!p.email })),
			],
		});
	}
	return out;
}

/** Siblings in their order: predecessors first (DEPENDS_ON among them), then by name. */
function orderSiblings(steps: ChainStep[]): ChainStep[] {
	const inSet = new Set(steps.map((s) => s.uuid));
	const waiting = new Map(steps.map((s) => [s.uuid, s.predecessors.filter((p) => inSet.has(p.uuid)).length]));
	const out: ChainStep[] = [];
	// Retired steps last; otherwise by name where the order does not say.
	const byName = (a: ChainStep, b: ChainStep) => Number(a.retired) - Number(b.retired) || a.name.localeCompare(b.name);
	const ready = () => steps.filter((s) => waiting.get(s.uuid) === 0 && !out.includes(s)).sort(byName);
	while (out.length < steps.length) {
		const next = ready()[0] ?? steps.filter((s) => !out.includes(s)).sort(byName)[0]; // a cycle: go on by name
		out.push(next);
		for (const s of steps) if (s.predecessors.some((p) => p.uuid === next.uuid)) waiting.set(s.uuid, (waiting.get(s.uuid) ?? 1) - 1);
	}
	return out;
}

/** Reads a value stream from roleALPHA: its steps in order, with roles, holders, gates and systems. */
export async function getValueStream(src: GraphSource, rootUuid: string, opts: { maxSteps?: number; maxDepth?: number } = {}): Promise<ValueStream> {
	const maxSteps = opts.maxSteps ?? 200;
	const maxDepth = opts.maxDepth ?? 6;
	const rootDetails = await src.details(rootUuid);
	const root = { uuid: rootDetails.uuid, name: rootDetails.name, customId: rootDetails.customId, subtype: text(rootDetails.data.subtype) };
	const steps: ChainStep[] = [];
	const seen = new Set<string>([rootUuid]);
	let truncated = false;

	const read = async (uuid: string, parentUuid: string, depth: number): Promise<ChainStep> => {
		const [d, rels] = await Promise.all([src.details(uuid), src.relationships(uuid)]);
		const sum = toStepSummary(d);
		const roles = (type: string) => edgesOf(rels, type, 'incoming').filter((r) => !isPerson(r.entityType)).map((r) => ({ uuid: r.uuid, name: r.name, entityType: r.entityType }));
		const deciding = roles('DECIDES_ON');
		return {
			uuid: d.uuid,
			name: d.name,
			customId: d.customId,
			subtype: sum.subtype,
			status: sum.status,
			frequency: sum.frequency,
			parentUuid,
			depth,
			isGate: sum.subtype === 'gate',
			isGrouping: edgesOf(rels, 'HAS_SUBPROCESS', 'outgoing').length > 0,
			retired: RETIRED.test(sum.status ?? ''),
			predecessors: edgesOf(rels, 'DEPENDS_ON', 'outgoing').map((r) => ({ uuid: r.uuid, name: r.name, outcome: null })),
			successors: edgesOf(rels, 'DEPENDS_ON', 'incoming').map((r) => ({ uuid: r.uuid, name: r.name, outcome: text(r.attributes?.ausgang) })),
			responsible: await rolesWithHolders(src, roles('RESPONSIBLE_FOR')),
			deciding: await rolesWithHolders(src, deciding.length > 0 ? deciding : roles('ACCOUNTABLE_FOR')),
			systems: edgesOf(rels, 'SUPPORTED_BY', 'outgoing').map((r) => ({ uuid: r.uuid, name: r.name, entry: text(r.attributes?.eingang), exit: text(r.attributes?.ausgang) })),
		};
	};

	const walk = async (parentUuid: string, depth: number): Promise<void> => {
		if (depth > maxDepth) return;
		const children = edgesOf(await src.relationships(parentUuid), 'HAS_SUBPROCESS', 'outgoing').filter((c) => !seen.has(c.uuid));
		const level: ChainStep[] = [];
		for (const c of children) {
			if (steps.length + level.length >= maxSteps) {
				truncated = true;
				break;
			}
			seen.add(c.uuid);
			level.push(await read(c.uuid, parentUuid, depth));
		}
		for (const step of orderSiblings(level)) {
			steps.push(step);
			if (step.isGrouping) await walk(step.uuid, depth + 1);
		}
	};
	await walk(rootUuid, 1);
	return { root, steps, truncated };
}

/** The value streams of a tenant: processes of subtype `process`, else the value chains. */
export async function listValueStreams(src: GraphSource): Promise<{ roots: Array<{ uuid: string; name: string; customId: string | null }>; notice: string | null }> {
	if (!src.list) throw new Error('This source cannot list entities; name the value streams');
	const { entities, notice } = await src.list('process');
	const bySubtype = new Map<string, Array<{ uuid: string; name: string; customId: string | null }>>();
	for (const e of entities) {
		const d = await src.details(e.uuid);
		const subtype = text(d.data.subtype) ?? '';
		if (RETIRED.test(String(d.data.status ?? ''))) continue;
		bySubtype.set(subtype, [...(bySubtype.get(subtype) ?? []), { uuid: d.uuid, name: d.name, customId: d.customId }]);
	}
	return { roots: bySubtype.get('process') ?? bySubtype.get('value_chain') ?? [], notice };
}

/** Value streams above the given steps (up HAS_SUBPROCESS to the nearest `process`, else the top). */
export async function valueStreamsOf(src: GraphSource, uuids: string[]): Promise<string[]> {
	const out = new Set<string>();
	for (const start of new Set(uuids)) {
		let uuid = start;
		let top = start;
		for (let i = 0; i < 12; i++) {
			const d = await src.details(uuid);
			if (text(d.data.subtype) === 'process') {
				out.add(uuid);
				top = '';
				break;
			}
			const parent = edgesOf(await src.relationships(uuid), 'HAS_SUBPROCESS', 'incoming')[0];
			if (!parent) break;
			uuid = parent.uuid;
			top = uuid;
		}
		if (top && top !== start) out.add(top);
	}
	return [...out];
}

// ---------------------------------------------------------------- what n8n runs

/** One row of a route table in any store: an event of a system starts a step, to run it or to have it decided. */
export interface RouteRow {
	event: string;
	step: string;
	action: 'run' | 'decide';
}

/**
 * Route rows from any store. Accepted columns: `event`, or `source`/`collection`/`object` plus
 * `state`/`status`; `step`/`step_custom_id`/`stepCustomId`; `action` (`run`, empty = run;
 * `decide`, `card`, `approval` = decide). Rows without a step only notify and are left out.
 */
export function normalizeRoutes(rows: unknown): RouteRow[] {
	const list = Array.isArray(rows) ? rows : [];
	const out: RouteRow[] = [];
	for (const raw of list) {
		const r = (raw && typeof raw === 'object' ? ((raw as Record<string, unknown>).json ?? raw) : {}) as Record<string, unknown>;
		const step = text(r.step ?? r.step_custom_id ?? r.stepCustomId);
		if (!step) continue;
		const source = text(r.source ?? r.collection ?? r.object ?? r.system);
		const state = text(r.state ?? r.status);
		const event = text(r.event) ?? [source, state].filter(Boolean).join(':');
		const action = String(r.action ?? 'run').trim().toLowerCase();
		out.push({ event: event || '(any)', step, action: ['decide', 'card', 'approval', 'decision'].includes(action) ? 'decide' : 'run' });
	}
	return out;
}

export interface ServingWorkflow {
	id: string;
	name: string;
	active: boolean;
	/** Bound to the step by the Workflow Builder; a change in roleALPHA reaches it. */
	managed: boolean;
	draft: boolean;
	/** UUIDs of the steps it serves. */
	steps: string[];
}

/** Which workflows serve which steps: bound to them, or naming their custom ID. Undo records never. */
export function servingWorkflows(raw: N8nWorkflow[], steps: Array<Pick<ChainStep, 'uuid' | 'customId'>>): ServingWorkflow[] {
	const out: ServingWorkflow[] = [];
	for (const w of raw) {
		const nodes = Array.isArray(w.nodes) ? w.nodes : [];
		if ((w as { isArchived?: boolean }).isArchived === true || readUndo({ nodes })) continue;
		const binding = readBinding({ nodes });
		const bound = new Set((binding?.entities ?? []).map((e) => e.toLowerCase()));
		if (binding?.draft?.entityUuid) bound.add(binding.draft.entityUuid.toLowerCase());
		const body = JSON.stringify(nodes);
		const served = steps.filter((s) => bound.has(s.uuid.toLowerCase()) || (!binding && !!s.customId && namesCustomId(body, s.customId))).map((s) => s.uuid);
		if (served.length === 0) continue;
		out.push({ id: String(w.id ?? ''), name: w.name, active: w.active === true, managed: !!binding && !binding.draft, draft: !!binding?.draft, steps: served });
	}
	return out;
}

// ---------------------------------------------------------------- the check

export type GapCode =
	| 'no_entry'
	| 'handover_unverified'
	| 'event_not_routed'
	| 'unbound_workflow'
	| 'inactive_workflow'
	| 'draft_waiting'
	| 'no_custom_id'
	| 'no_responsible_role'
	| 'no_executor'
	| 'route_without_agent'
	| 'on_demand_without_person'
	| 'no_decider'
	| 'no_deciding_person'
	| 'gate_not_requested'
	| 'outcomes_not_modelled'
	| 'route_to_retired'
	| 'workflow_for_retired'
	| 'no_steps'
	| 'truncated';

export type Severity = 'error' | 'warning' | 'info';

export interface ChainGap {
	code: GapCode;
	severity: Severity;
	stepUuid: string | null;
	stepName: string | null;
	message: string;
}

export interface EntryKind {
	kind: 'schedule' | 'route' | 'decision' | 'workflow' | 'handover' | 'on_demand';
	detail: string;
}

export interface StepCoverage {
	uuid: string;
	name: string;
	customId: string | null;
	kind: 'step' | 'gate' | 'group' | 'retired';
	entries: EntryKind[];
	executors: string[];
	next: string[];
	gaps: ChainGap[];
}

export interface ChainCheck {
	valueStream: ValueStream['root'];
	ok: boolean;
	errors: number;
	warnings: number;
	steps: StepCoverage[];
	gaps: ChainGap[];
	report: string;
}

export type Language = 'en' | 'de';

const SEVERITY: Record<GapCode, Severity> = {
	no_entry: 'error',
	handover_unverified: 'warning',
	event_not_routed: 'error',
	unbound_workflow: 'warning',
	inactive_workflow: 'warning',
	draft_waiting: 'info',
	no_custom_id: 'warning',
	no_responsible_role: 'error',
	no_executor: 'error',
	route_without_agent: 'warning',
	on_demand_without_person: 'warning',
	no_decider: 'error',
	no_deciding_person: 'error',
	gate_not_requested: 'error',
	outcomes_not_modelled: 'warning',
	route_to_retired: 'error',
	workflow_for_retired: 'warning',
	no_steps: 'error',
	truncated: 'warning',
};

type Vars = Record<string, string>;
const MESSAGES: Record<GapCode, Record<Language, (v: Vars) => string>> = {
	no_entry: {
		en: () => 'Nothing starts this step: no frequency the scheduler covers, no route, no workflow, no predecessor.',
		de: () => 'Nichts startet diesen Schritt: keine Frequenz für den Scheduler, keine Route, kein Workflow, kein Vorgänger.',
	},
	handover_unverified: {
		en: (v) => `It only follows ${v.pred}. Nothing in n8n starts it then, unless what ${v.pred} leaves behind is its entry: model the exit and entry on SUPPORTED_BY, or add a route.`,
		de: (v) => `Er folgt nur auf ${v.pred}. Nichts in n8n startet ihn dann, außer was ${v.pred} hinterlässt, ist sein Eingang: Ausgang und Eingang an SUPPORTED_BY modellieren oder eine Route anlegen.`,
	},
	event_not_routed: {
		en: (v) => `roleALPHA says ${v.system} starts it on "${v.event}", but no route leads from that event to the step.`,
		de: (v) => `Laut roleALPHA startet ${v.system} ihn bei „${v.event}“, aber keine Route führt von diesem Ereignis zum Schritt.`,
	},
	unbound_workflow: {
		en: (v) => `Only workflow "${v.workflow}" starts it, and it is not bound to the step, so a change in roleALPHA does not reach it.`,
		de: (v) => `Nur der Workflow „${v.workflow}“ startet ihn, und er ist nicht an den Schritt gebunden; eine Änderung in roleALPHA erreicht ihn nicht.`,
	},
	inactive_workflow: {
		en: (v) => `Workflow "${v.workflow}" serves it but is inactive.`,
		de: (v) => `Der Workflow „${v.workflow}“ bedient ihn, ist aber inaktiv.`,
	},
	draft_waiting: {
		en: (v) => `Draft "${v.workflow}" for it waits for approval.`,
		de: (v) => `Der Entwurf „${v.workflow}“ dafür wartet auf Freigabe.`,
	},
	no_custom_id: {
		en: () => 'It has no custom ID, so no route and no workflow can name it.',
		de: () => 'Er hat keine Custom ID; keine Route und kein Workflow kann ihn benennen.',
	},
	no_responsible_role: {
		en: () => 'No role is responsible for it (RESPONSIBLE_FOR).',
		de: () => 'Keine Rolle ist für ihn verantwortlich (RESPONSIBLE_FOR).',
	},
	no_executor: {
		en: (v) => `Nobody can do it: no active agent and no person with an address fills ${v.roles}.${v.inactive ? ` Not available: ${v.inactive}.` : ''}`,
		de: (v) => `Niemand kann ihn ausführen: Weder ein aktiver Agent noch eine Person mit Adresse füllt ${v.roles}.${v.inactive ? ` Nicht verfügbar: ${v.inactive}.` : ''}`,
	},
	route_without_agent: {
		en: () => 'A route starts the runner, but no active agent fills a responsible role; people are not started by it.',
		de: () => 'Eine Route startet den Runner, aber kein aktiver Agent füllt eine verantwortliche Rolle; Personen startet sie nicht.',
	},
	on_demand_without_person: {
		en: () => 'It runs on demand, but no person with an address fills a responsible role to ask for it.',
		de: () => 'Er läuft auf Anforderung, aber keine Person mit Adresse füllt eine verantwortliche Rolle, die ihn anstoßen kann.',
	},
	no_decider: {
		en: () => 'No role decides on this gate (DECIDES_ON, else ACCOUNTABLE_FOR).',
		de: () => 'Keine Rolle entscheidet über dieses Gate (DECIDES_ON, sonst ACCOUNTABLE_FOR).',
	},
	no_deciding_person: {
		en: (v) => `No person with an address fills ${v.roles}; agents never decide.`,
		de: (v) => `Keine Person mit Adresse füllt ${v.roles}; Agenten entscheiden nie.`,
	},
	gate_not_requested: {
		en: () => 'Nobody is asked to decide: no decision route and no workflow for this gate.',
		de: () => 'Niemand wird um die Entscheidung gebeten: keine Entscheidungsroute und kein Workflow für dieses Gate.',
	},
	outcomes_not_modelled: {
		en: (v) => `Its successors (${v.next}) carry no outcome (DEPENDS_ON.ausgang), so after the decision the chain cannot tell where go, recycle or kill lead.`,
		de: (v) => `Seine Nachfolger (${v.next}) tragen keinen Ausgang (DEPENDS_ON.ausgang); nach der Entscheidung ist offen, wohin go, recycle oder kill führen.`,
	},
	route_to_retired: {
		en: (v) => `A route (${v.event}) still starts this retired step.`,
		de: (v) => `Eine Route (${v.event}) startet diesen stillgelegten Schritt noch.`,
	},
	workflow_for_retired: {
		en: (v) => `Active workflow "${v.workflow}" still serves this retired step.`,
		de: (v) => `Der aktive Workflow „${v.workflow}“ bedient diesen stillgelegten Schritt noch.`,
	},
	no_steps: {
		en: () => 'The value stream has no steps (HAS_SUBPROCESS).',
		de: () => 'Der Wertstrom hat keine Schritte (HAS_SUBPROCESS).',
	},
	truncated: {
		en: (v) => `Only the first ${v.max} steps were read.`,
		de: (v) => `Nur die ersten ${v.max} Schritte wurden gelesen.`,
	},
};

const list = (items: string[], lang: Language) => {
	if (items.length <= 1) return items.join('');
	return `${items.slice(0, -1).join(', ')} ${lang === 'de' ? 'und' : 'and'} ${items[items.length - 1]}`;
};
const quote = (s: string, lang: Language) => (lang === 'de' ? `„${s}“` : `"${s}"`);

export interface CheckOptions {
	routes?: RouteRow[];
	workflows?: ServingWorkflow[];
	/** Whether a generic scheduler starts every step with a frequency (default true). */
	schedulerCoversFrequency?: boolean;
	language?: Language;
}

/** Compares the chain in roleALPHA with what n8n runs; the same answer every time. */
export function checkChain(stream: ValueStream, opts: CheckOptions = {}): ChainCheck {
	const lang = opts.language ?? 'en';
	const routes = opts.routes ?? [];
	const workflows = opts.workflows ?? [];
	const covers = opts.schedulerCoversFrequency !== false;
	const byUuid = new Map(stream.steps.map((s) => [s.uuid, s]));
	const all: ChainGap[] = [];
	const coverage: StepCoverage[] = [];

	const gap = (step: ChainStep | null, code: GapCode, vars: Vars = {}): ChainGap => {
		const g = { code, severity: SEVERITY[code], stepUuid: step?.uuid ?? null, stepName: step?.name ?? null, message: MESSAGES[code][lang](vars) };
		all.push(g);
		return g;
	};

	if (stream.steps.length === 0) gap(null, 'no_steps');
	if (stream.truncated) gap(null, 'truncated', { max: String(stream.steps.length) });

	for (const step of stream.steps) {
		const gaps: ChainGap[] = [];
		const add = (code: GapCode, vars: Vars = {}) => gaps.push(gap(step, code, vars));
		const myRoutes = step.customId ? routes.filter((r) => r.step === step.customId) : [];
		const mine = workflows.filter((w) => w.steps.includes(step.uuid));
		const nameOf = (uuid: string) => byUuid.get(uuid)?.name ?? '';
		const next = step.successors.map((s) => (s.outcome ? `${s.outcome} → ${s.name || nameOf(s.uuid)}` : s.name || nameOf(s.uuid)));

		if (step.retired) {
			for (const r of myRoutes) add('route_to_retired', { event: r.event });
			for (const w of mine.filter((w) => w.active && !w.draft)) add('workflow_for_retired', { workflow: w.name });
			coverage.push({ uuid: step.uuid, name: step.name, customId: step.customId, kind: 'retired', entries: [], executors: [], next, gaps });
			continue;
		}
		if (step.isGrouping) {
			coverage.push({ uuid: step.uuid, name: step.name, customId: step.customId, kind: 'group', entries: [], executors: [], next, gaps });
			continue;
		}

		// Entry: what starts it.
		const entries: EntryKind[] = [];
		const freq = step.frequency ?? '';
		if (covers && (SCHEDULED_FREQUENCIES as readonly string[]).includes(freq)) entries.push({ kind: 'schedule', detail: freq });
		for (const r of myRoutes) entries.push({ kind: r.action === 'decide' ? 'decision' : 'route', detail: r.event });
		for (const w of mine) {
			if (w.draft) add('draft_waiting', { workflow: w.name });
			else if (!w.active) add('inactive_workflow', { workflow: w.name });
			else entries.push({ kind: 'workflow', detail: w.name });
		}
		const people = (roles: ChainRole[]) => roles.flatMap((r) => r.holders.filter((h) => h.kind === 'person' && h.available));
		const agents = (roles: ChainRole[]) => roles.flatMap((r) => r.holders.filter((h) => h.kind === 'agent' && h.available));
		if (freq === 'on_demand') {
			if (people(step.responsible).length > 0) entries.push({ kind: 'on_demand', detail: freq });
			else add('on_demand_without_person');
		}
		// A hand-over counts as proven only where the exit of a predecessor is the modelled entry of this step.
		const myEntries = new Set(step.systems.map((s) => s.entry).filter((e): e is string => !!e));
		for (const p of step.predecessors) {
			const pred = byUuid.get(p.uuid);
			const exits = (pred?.systems ?? []).map((s) => s.exit).filter((e): e is string => !!e);
			const hit = exits.find((e) => myEntries.has(e));
			if (hit) entries.push({ kind: 'handover', detail: `${pred?.name ?? p.name}: ${hit}` });
		}
		for (const s of step.systems) {
			if (s.entry && !routes.some((r) => r.event === s.entry && r.step === step.customId)) add('event_not_routed', { system: quote(s.name, lang), event: s.entry });
		}
		const started = entries.length > 0;
		// A gate that nobody is asked about is named below (gate_not_requested).
		if (!started && !step.isGate) {
			if (step.predecessors.length > 0) add('handover_unverified', { pred: list(step.predecessors.map((p) => quote(p.name || nameOf(p.uuid), lang)), lang) });
			else add('no_entry');
		}
		if (!step.customId && !started) add('no_custom_id');
		const live = mine.filter((w) => w.active && !w.draft);
		if (live.length > 0 && live.every((w) => !w.managed) && myRoutes.length === 0 && !entries.some((e) => e.kind === 'schedule')) add('unbound_workflow', { workflow: live[0].name });

		// Executor: who does it.
		let executors: string[];
		if (step.isGate) {
			const deciders = people(step.deciding);
			executors = deciders.map((p) => p.name);
			if (step.deciding.length === 0) add('no_decider');
			else if (deciders.length === 0) add('no_deciding_person', { roles: list(step.deciding.map((r) => quote(r.name, lang)), lang) });
			if (!entries.some((e) => e.kind === 'decision' || e.kind === 'workflow')) add('gate_not_requested');
			if (step.successors.length > 0 && step.successors.every((s) => !s.outcome)) add('outcomes_not_modelled', { next: list(step.successors.map((s) => quote(s.name || nameOf(s.uuid), lang)), lang) });
		} else {
			const a = agents(step.responsible);
			const p = people(step.responsible);
			executors = [...a.map((h) => h.name), ...p.map((h) => h.name)];
			if (step.responsible.length === 0) add('no_responsible_role');
			else if (executors.length === 0) {
				const inactive = step.responsible.flatMap((r) => r.holders.filter((h) => !h.available).map((h) => h.name));
				add('no_executor', { roles: list(step.responsible.map((r) => quote(r.name, lang)), lang), inactive: inactive.join(', ') });
			} else if (a.length === 0 && myRoutes.some((r) => r.action === 'run')) add('route_without_agent');
		}
		coverage.push({ uuid: step.uuid, name: step.name, customId: step.customId, kind: step.isGate ? 'gate' : 'step', entries, executors, next, gaps });
	}

	const errors = all.filter((g) => g.severity === 'error').length;
	const warnings = all.filter((g) => g.severity === 'warning').length;
	const result: ChainCheck = { valueStream: stream.root, ok: errors === 0, errors, warnings, steps: coverage, gaps: all, report: '' };
	result.report = chainReport(result, lang);
	return result;
}

const ENTRY_LABEL: Record<Language, Record<EntryKind['kind'], string>> = {
	en: { schedule: 'schedule', route: 'route', decision: 'decision request', workflow: 'workflow', handover: 'hand-over', on_demand: 'on demand' },
	de: { schedule: 'Zeitplan', route: 'Route', decision: 'Entscheidungsanfrage', workflow: 'Workflow', handover: 'Übergabe', on_demand: 'auf Anforderung' },
};

/** The check as Markdown: a task text for whoever builds the workflows, and a report for the owner. */
export function chainReport(check: ChainCheck, lang: Language = 'en'): string {
	const t = lang === 'de'
		? { title: 'Kette', ok: 'vollständig abgebildet', bad: (e: number, w: number) => `${e} Lücke(n), ${w} Hinweis(e)`, start: 'Start', by: 'Ausführung', next: 'Weiter', none: '–', group: 'gruppiert', retired: 'stillgelegt', stream: 'Wertstrom' }
		: { title: 'Chain', ok: 'fully covered', bad: (e: number, w: number) => `${e} gap(s), ${w} warning(s)`, start: 'Start', by: 'Done by', next: 'Next', none: '–', group: 'groups steps', retired: 'retired', stream: 'Value stream' };
	const head = `## ${t.title}: ${check.valueStream.name}${check.valueStream.customId ? ` (${check.valueStream.customId})` : ''}`;
	const lines = [head, '', `${check.ok ? '✅' : '❌'} ${check.ok && check.warnings === 0 ? t.ok : t.bad(check.errors, check.warnings)}`, ''];
	for (const g of check.gaps.filter((x) => x.stepUuid === null)) lines.push(`- ${g.severity === 'error' ? '❌' : '⚠️'} ${t.stream}: ${g.message}`);
	for (const s of check.steps) {
		const id = s.customId ? ` \`${s.customId}\`` : '';
		if (s.kind === 'group' || s.kind === 'retired') {
			lines.push(`- **${s.name}**${id} (${s.kind === 'group' ? t.group : t.retired})`);
		} else {
			const start = s.entries.length ? s.entries.map((e) => `${ENTRY_LABEL[lang][e.kind]} ${e.detail}`).join('; ') : t.none;
			lines.push(`- **${s.name}**${id}${s.kind === 'gate' ? ' ◆' : ''}: ${t.start} ${start} · ${t.by} ${s.executors.length ? s.executors.join(', ') : t.none} · ${t.next} ${s.next.length ? s.next.join(', ') : t.none}`);
		}
		for (const g of s.gaps) lines.push(`  - ${g.severity === 'error' ? '❌' : g.severity === 'warning' ? '⚠️' : 'ℹ️'} ${g.message}`);
	}
	return lines.join('\n');
}

// ---------------------------------------------------------------- only what changed

/** What the gaps of a check are, independent of language and wording. */
export function gapsFingerprint(check: Pick<ChainCheck, 'gaps'>): string {
	const keys = check.gaps.map((g) => `${g.stepUuid ?? '-'}|${g.code}`).sort();
	return createHash('sha256').update(keys.join('\n'), 'utf8').digest('hex').slice(0, 32);
}

export interface ChangedCheck {
	/** `first`: never reported before and has gaps; `changed`: other gaps than last time; `fixed`: no gaps any more. */
	since: 'first' | 'changed' | 'fixed';
	check: ChainCheck;
}

/**
 * Keeps only the checks whose gaps differ from the last report, so a daily run does not repeat
 * itself. A value stream without gaps that was never reported stays quiet.
 */
export function onlyChanged(checks: ChainCheck[], seen: Record<string, string>): { changed: ChangedCheck[]; seen: Record<string, string> } {
	const next = { ...seen };
	const changed: ChangedCheck[] = [];
	for (const check of checks) {
		const key = check.valueStream?.uuid ?? '-';
		const print = gapsFingerprint(check);
		const before = seen[key];
		next[key] = print;
		if (before === print) continue;
		if (before === undefined && check.gaps.length === 0) continue;
		changed.push({ since: before === undefined ? 'first' : check.gaps.length === 0 ? 'fixed' : 'changed', check });
	}
	return { changed, seen: next };
}
