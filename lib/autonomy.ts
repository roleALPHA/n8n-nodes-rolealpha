/**
 * Release by risk. How far the Workflow Builder may act without a click is not set in n8n but
 * in roleALPHA: a policy with the custom ID `automation:autonomie-<1..4>` that APPLIES_TO a
 * process (a value stream, a step) sets the level for it and, down HAS_SUBPROCESS, for all its
 * steps. The levels follow the company's autonomy levels for AI:
 *
 *   1 assistance   the system proposes, a person decides and acts
 *   2 preparation  the system prepares, a person checks and approves      (the default)
 *   3 limited      the system carries out clearly defined actions, a person watches
 *   4 extensive    the system decides and acts within set limits, a person sets the limits
 *
 * Each checked proposal gets a risk class, and each class a level from which it is applied
 * without asking first. Code and credentials still to be set never are. Fail-closed: whatever
 * cannot be read counts as "no policy", and then every change waits for approval as before.
 */

import type { EntityChange } from './changes';
import type { GraphSource } from './graph';
import type { ManagedWorkflow, PlanCheck } from './workflows';

export const AUTONOMY_PREFIX = 'automation:autonomie-';

export type AutonomyLevel = 1 | 2 | 3 | 4;

export type RiskClass = 'narrowing' | 'template' | 'model' | 'code' | 'new_credential';

/** From which level a class is applied without asking; null: never. */
export const AUTO_FROM_LEVEL: Record<RiskClass, AutonomyLevel | null> = {
	narrowing: 3,
	template: 3,
	model: 4,
	code: null,
	new_credential: null,
};

export const DEFAULT_MAX_AUTO_PER_PASS = 3;

export interface Autonomy {
	/** null: no policy applies, or it could not be read. Nothing is applied without asking then. */
	level: AutonomyLevel | null;
	policy: { uuid: string; name: string; customId: string } | null;
	/** The entity the policy applies to: the step itself or a process above it. */
	appliesTo: { uuid: string; name: string } | null;
	reason: string;
	/** Something could not be read; the pass then applies nothing by itself. */
	readFailed?: boolean;
}

const NOT_IN_FORCE = /^(draft|entwurf|retired|archived|archiviert|inactive|inaktiv|withdrawn|zurückgezogen)$/i;
const MAX_DEPTH = 12;

/** The level a custom ID names, if it is an autonomy policy of this prefix. */
export function levelOf(customId: unknown, prefix: string = AUTONOMY_PREFIX): AutonomyLevel | null {
	if (typeof customId !== 'string' || prefix === '' || !customId.toLowerCase().startsWith(prefix.toLowerCase())) return null;
	const rest = customId.slice(prefix.length).trim();
	return /^[1-4]$/.test(rest) ? (Number(rest) as AutonomyLevel) : null;
}

const none = (reason: string, readFailed = false): Autonomy => ({ level: null, policy: null, appliesTo: null, reason, ...(readFailed ? { readFailed } : {}) });

/**
 * The autonomy level of one entity: the nearest policy on the entity or on a process above it
 * (HAS_SUBPROCESS, upwards). Two policies at the same distance: the lower level wins.
 */
export async function autonomyFor(src: GraphSource, entityUuid: string, opts: { prefix?: string } = {}): Promise<Autonomy> {
	const prefix = opts.prefix ?? AUTONOMY_PREFIX;
	const seen = new Set<string>([entityUuid]);
	let frontier = [entityUuid];
	try {
		for (let depth = 0; depth <= MAX_DEPTH && frontier.length > 0; depth++) {
			const found: Autonomy[] = [];
			const next: string[] = [];
			for (const uuid of frontier) {
				const rels = await src.relationships(uuid);
				for (const r of rels) {
					if (r.type === 'APPLIES_TO' && r.direction === 'incoming') {
						const p = await src.details(r.uuid);
						const level = levelOf(p.customId, prefix);
						if (level === null || NOT_IN_FORCE.test(String(p.data.status ?? ''))) continue;
						const holder = await src.details(uuid);
						const at = uuid === entityUuid ? `"${holder.name}" itself` : `"${holder.name}" above it`;
						found.push({ level, policy: { uuid: p.uuid, name: p.name, customId: p.customId as string }, appliesTo: { uuid, name: holder.name }, reason: `Policy "${p.name}" (${p.customId}) applies to ${at}` });
					}
					if (r.type === 'HAS_SUBPROCESS' && r.direction === 'incoming' && !seen.has(r.uuid)) {
						seen.add(r.uuid);
						next.push(r.uuid);
					}
				}
			}
			if (found.length > 0) return found.reduce((a, b) => ((b.level as number) < (a.level as number) ? b : a));
			frontier = next;
		}
	} catch (error) {
		return none(`roleALPHA could not be read for the autonomy level: ${(error as Error).message}`, true);
	}
	return none('No autonomy policy applies; every change waits for approval');
}

/** The level for a change that touches several entities: the lowest of them, and none if one has none. */
export async function autonomyForAll(src: GraphSource, entityUuids: string[], opts: { prefix?: string } = {}): Promise<Autonomy> {
	const uuids = [...new Set(entityUuids.filter(Boolean))];
	if (uuids.length === 0) return none('No existing entity to read the autonomy level from; the change waits for approval');
	let lowest: Autonomy | null = null;
	for (const uuid of uuids) {
		const a = await autonomyFor(src, uuid, opts);
		if (a.level === null) return a;
		if (!lowest || (a.level as number) < (lowest.level as number)) lowest = a;
	}
	return lowest as Autonomy;
}

/**
 * The entities whose level counts for a proposal: what the workflow is and will be bound to.
 * A removed entity no longer exists, so it cannot count.
 */
export function autonomyEntities(plan: Pick<PlanCheck, 'action' | 'targetWorkflowId' | 'bindEntity'>, change: Pick<EntityChange, 'uuid' | 'change'>, workflows: Pick<ManagedWorkflow, 'id' | 'entities'>[]): string[] {
	const target = plan.targetWorkflowId ? workflows.find((w) => w.id === plan.targetWorkflowId) : undefined;
	const set = new Set((target?.entities ?? []).map((e) => e.toLowerCase()));
	if (plan.action === 'create' || plan.bindEntity !== false) set.add(change.uuid.toLowerCase());
	if (change.change === 'removed') set.delete(change.uuid.toLowerCase());
	return [...set];
}

/** The risk class of a checked proposal; null when it changes nothing. */
export function classifyRisk(plan: Pick<PlanCheck, 'ok' | 'action' | 'template' | 'code' | 'missingCredentials'>): RiskClass | null {
	if (!plan.ok || plan.action === 'none') return null;
	if (plan.action === 'deactivate') return 'narrowing';
	if ((plan.code ?? []).length > 0) return 'code';
	if ((plan.missingCredentials ?? []).length > 0) return 'new_credential';
	return plan.template ? 'template' : 'model';
}

export interface AutoDecision {
	autoApply: boolean;
	autoReason: string;
}

/** Whether a proposal of this class may be applied without asking at this level. */
export function decideAuto(risk: RiskClass | null, autonomy: Pick<Autonomy, 'level' | 'reason'>): AutoDecision {
	if (risk === null) return { autoApply: false, autoReason: 'Nothing to apply' };
	const from = AUTO_FROM_LEVEL[risk];
	if (from === null) return { autoApply: false, autoReason: `A change of class "${risk}" always waits for approval` };
	if (autonomy.level === null) return { autoApply: false, autoReason: autonomy.reason };
	if (autonomy.level < from) return { autoApply: false, autoReason: `Autonomy level ${autonomy.level}; a change of class "${risk}" runs by itself from level ${from}` };
	return { autoApply: true, autoReason: `Autonomy level ${autonomy.level} (${autonomy.reason}); class "${risk}" runs by itself from level ${from}` };
}

/**
 * The limits of one pass, after all its proposals are known: a pass in which anything failed
 * to read applies nothing by itself, and at most `max` changes are applied by themselves; the
 * rest wait for approval.
 */
export function limitPass<T extends Partial<AutoDecision> & { decidedBy?: string; error?: unknown; autonomy?: { readFailed?: boolean } | null }>(results: T[], max: number = DEFAULT_MAX_AUTO_PER_PASS): T[] {
	const failed = results.some((r) => r.decidedBy === 'failed' || r.error !== undefined || r.autonomy?.readFailed === true);
	let used = 0;
	return results.map((r) => {
		if (!r.autoApply) return r;
		if (failed) return { ...r, autoApply: false, autoReason: 'Something could not be read in this run, so nothing is applied by itself; it waits for approval' };
		if (used >= Math.max(0, max)) return { ...r, autoApply: false, autoReason: `Already ${used} changes applied by themselves in this run (limit ${max}); this one waits for approval` };
		used++;
		return r;
	});
}
