import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EntityChange } from '../lib/changes';
import { AUTO_FROM_LEVEL, autonomyEntities, autonomyFor, autonomyForAll, classifyRisk, decideAuto, levelOf, limitPass } from '../lib/autonomy';
import { issueToken, verifyToken } from '../lib/approvalToken';
import { buildDigest } from '../lib/digest';
import {
	applyDraft,
	checkPlan,
	contentHash,
	DEFAULT_NODE_TYPES,
	draftHash,
	draftWorkflow,
	findRunner,
	markerNode,
	MANAGED_TAG,
	N8nApi,
	pruneUndo,
	readBinding,
	readUndo,
	ruleDeactivation,
	summarizeOthers,
	summarizeWorkflows,
	undoChange,
	UNDO_TAG,
	type N8nWorkflow,
	type PlanContext,
} from '../lib/workflows';
import { RoleAlphaWorkflowBuilder } from '../nodes/RoleAlphaWorkflowBuilder/RoleAlphaWorkflowBuilder.node';
import { FakeGraph } from './fixtures';

const CHAIN = 'v4000000-0000-4000-8000-000000000001';
const STREAM = 'v4000000-0000-4000-8000-000000000002';
const STEP = 's4000000-0000-4000-8000-000000000001';
const OTHER = 's4000000-0000-4000-8000-000000000002';
const P3 = 'p4000000-0000-4000-8000-000000000003';
const P4 = 'p4000000-0000-4000-8000-000000000004';
const P2 = 'p4000000-0000-4000-8000-000000000002';
const PDRAFT = 'p4000000-0000-4000-8000-000000000009';
const PLAIN = 'p4000000-0000-4000-8000-000000000010';
const SEAL_KEY = 'k'.repeat(16) + '0123456789abcdef0123';
const NOW = new Date('2026-12-01T08:00:00Z');

/** A value chain above a value stream above a step; policies hang on the levels given. */
function graph(rels: Array<[string, string, string]> = [], failOn: string[] = []): FakeGraph {
	return new FakeGraph(
		{
			[CHAIN]: { name: 'Sales', type: 'Value Creation', data: { subtype: 'value_chain' } },
			[STREAM]: { name: 'Offers', type: 'Value Creation', data: { subtype: 'process' } },
			[STEP]: { name: 'Send offer', type: 'Value Creation', customId: 'x:send', data: { subtype: 'subprocess', status: 'active' } },
			[OTHER]: { name: 'Plan', type: 'Value Creation', customId: 'x:plan', data: { subtype: 'subprocess' } },
			[P3]: { name: 'Limited execution', type: 'Policies', customId: 'automation:autonomie-3', data: { status: 'active' } },
			[P4]: { name: 'Extensive', type: 'Policies', customId: 'automation:autonomie-4', data: { status: 'active' } },
			[P2]: { name: 'Preparation', type: 'Policies', customId: 'automation:autonomie-2', data: {} },
			[PDRAFT]: { name: 'Not yet', type: 'Policies', customId: 'automation:autonomie-4', data: { status: 'draft' } },
			[PLAIN]: { name: 'Four eyes', type: 'Policies', customId: 'x:p1', data: { status: 'active' } },
		},
		[[CHAIN, 'HAS_SUBPROCESS', STREAM], [STREAM, 'HAS_SUBPROCESS', STEP], [PLAIN, 'APPLIES_TO', STEP], ...rels],
		new Set(failOn),
	);
}

// ---------------------------------------------------------------- the level from roleALPHA

test('The level is read from the custom ID of a policy, and only with the prefix', () => {
	assert.equal(levelOf('automation:autonomie-3'), 3);
	assert.equal(levelOf('AUTOMATION:Autonomie-4'), 4);
	assert.equal(levelOf('automation:autonomie-5'), null);
	assert.equal(levelOf('automation:autonomie-'), null);
	assert.equal(levelOf('x:autonomie-3'), null);
	assert.equal(levelOf('ops:level-2', 'ops:level-'), 2);
	assert.equal(levelOf('automation:autonomie-3', ''), null);
});

test('A policy on the value stream applies to its steps; the nearest one wins', async () => {
	const inherited = await autonomyFor(graph([[P3, 'APPLIES_TO', STREAM], [P4, 'APPLIES_TO', CHAIN]]), STEP);
	assert.equal(inherited.level, 3);
	assert.equal(inherited.appliesTo?.uuid, STREAM);
	assert.match(inherited.reason, /"Offers" above it/);
	const own = await autonomyFor(graph([[P4, 'APPLIES_TO', STEP], [P3, 'APPLIES_TO', STREAM]]), STEP);
	assert.deepEqual([own.level, own.policy?.uuid], [4, P4]);
});

test('Two policies at the same distance: the lower level wins; drafts and unrelated policies do not count', async () => {
	assert.equal((await autonomyFor(graph([[P4, 'APPLIES_TO', STREAM], [P3, 'APPLIES_TO', STREAM]]), STEP)).level, 3);
	assert.equal((await autonomyFor(graph([[PDRAFT, 'APPLIES_TO', STEP], [P3, 'APPLIES_TO', CHAIN]]), STEP)).level, 3);
});

test('Without a policy, or when roleALPHA cannot be read, there is no level', async () => {
	const none = await autonomyFor(graph(), STEP);
	assert.equal(none.level, null);
	assert.match(none.reason, /waits for approval/);
	const down = await autonomyFor(graph([[P4, 'APPLIES_TO', STREAM]], [STREAM]), STEP);
	assert.deepEqual([down.level, down.readFailed], [null, true]);
});

test('For several entities the lowest level counts, and one without a level stops it', async () => {
	const g = graph([[P4, 'APPLIES_TO', STEP], [P3, 'APPLIES_TO', OTHER]]);
	assert.equal((await autonomyForAll(g, [STEP, OTHER])).level, 3);
	assert.equal((await autonomyForAll(graph([[P4, 'APPLIES_TO', STEP]]), [STEP, OTHER])).level, null);
	assert.equal((await autonomyForAll(g, [])).level, null);
});

test('What a workflow is and will be bound to counts; a removed entity does not', () => {
	const workflows = [{ id: 'w1', entities: [OTHER] }];
	const change = (c: EntityChange['change']) => ({ uuid: STEP, change: c });
	assert.deepEqual(autonomyEntities({ action: 'create', targetWorkflowId: null, bindEntity: true }, change('created'), workflows), [STEP]);
	assert.deepEqual(autonomyEntities({ action: 'update', targetWorkflowId: 'w1', bindEntity: true }, change('changed'), workflows).sort(), [OTHER, STEP].sort());
	assert.deepEqual(autonomyEntities({ action: 'update', targetWorkflowId: 'w1', bindEntity: false }, change('changed'), workflows), [OTHER]);
	assert.deepEqual(autonomyEntities({ action: 'deactivate', targetWorkflowId: 'w1', bindEntity: true }, change('removed'), workflows), [OTHER]);
});

// ---------------------------------------------------------------- risk and decision

test('Each proposal gets a risk class; code and missing credentials never run by themselves', () => {
	const base = { ok: true, action: 'create' as const };
	assert.equal(classifyRisk({ ...base, action: 'none' }), null);
	assert.equal(classifyRisk({ ...base, ok: false }), null);
	assert.equal(classifyRisk({ ...base, action: 'deactivate' }), 'narrowing');
	assert.equal(classifyRisk({ ...base, template: 'schedule' }), 'template');
	assert.equal(classifyRisk(base), 'model');
	assert.equal(classifyRisk({ ...base, template: 'event', missingCredentials: ['httpHeaderAuth'] }), 'new_credential');
	assert.equal(classifyRisk({ ...base, code: [{ node: 'Shape', tests: 1 }], missingCredentials: ['x'] }), 'code');
	assert.deepEqual(AUTO_FROM_LEVEL, { narrowing: 3, template: 3, model: 4, code: null, new_credential: null });
});

test('The level decides: 3 applies narrowing and templates, 4 also free model answers', () => {
	const at = (level: 1 | 2 | 3 | 4 | null) => ({ level, reason: 'r' });
	assert.equal(decideAuto('template', at(2)).autoApply, false);
	assert.equal(decideAuto('template', at(3)).autoApply, true);
	assert.equal(decideAuto('narrowing', at(3)).autoApply, true);
	assert.equal(decideAuto('model', at(3)).autoApply, false);
	assert.equal(decideAuto('model', at(4)).autoApply, true);
	assert.equal(decideAuto('code', at(4)).autoApply, false);
	assert.equal(decideAuto('new_credential', at(4)).autoApply, false);
	assert.equal(decideAuto('template', at(null)).autoApply, false);
	assert.match(decideAuto('model', at(3)).autoReason, /from level 4/);
});

test('A run in which something failed applies nothing by itself, and at most the limit', () => {
	const yes = { autoApply: true, autoReason: 'ok' };
	const limited = limitPass([yes, yes, { autoApply: false, autoReason: 'no' }, yes], 2);
	assert.deepEqual(limited.map((r) => r.autoApply), [true, true, false, false]);
	assert.match(limited[3].autoReason as string, /limit 2/);
	assert.deepEqual(limitPass<{ autoApply?: boolean; decidedBy?: string }>([yes, { decidedBy: 'failed' }]).map((r) => r.autoApply), [false, undefined]);
	assert.deepEqual(limitPass<{ autoApply?: boolean; error?: string }>([yes, { error: 'boom' }]).map((r) => r.autoApply), [false, undefined]);
	assert.deepEqual(limitPass([yes, { ...yes, autonomy: { readFailed: true } }]).map((r) => r.autoApply), [false, false]);
});

// ---------------------------------------------------------------- deterministic deactivation

const change = (extra: Partial<EntityChange> = {}): EntityChange => ({ change: 'changed', uuid: STEP, name: 'Send offer', entityType: 'process', customId: 'x:send', changedAt: '2026-12-01T07:00:00.000Z', relationships: [], workflows: [], ...extra });

function managedWf(id: string, entities: string[], extra: Partial<N8nWorkflow> = {}): N8nWorkflow {
	return {
		id,
		name: `Workflow ${id}`,
		active: true,
		versionId: 'v1',
		nodes: [{ id: `${id}a`, name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0], parameters: { rule: { interval: [{ field: 'hours' }] } } }, { id: `${id}b`, name: 'Map', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [240, 0], parameters: { a: 1 } }, markerNode({ managed: true, entities })],
		connections: { Schedule: { main: [[{ node: 'Map', type: 'main', index: 0 }]] } },
		settings: {},
		...extra,
	};
}

const planCtx = (c: EntityChange, workflows: N8nWorkflow[], entity: unknown): PlanContext => {
	const m = summarizeWorkflows(workflows);
	return { change: c, entity, workflows: m.workflows, affected: m.workflows.filter((w) => w.entities.includes(c.uuid)).map((w) => ({ workflowId: w.id, name: w.name, as: 'bound' as const })), credentials: m.credentials, nodeTypes: DEFAULT_NODE_TYPES };
};

test('A workflow that exists only for a removed or retired step is deactivated by rule', () => {
	const retired = ruleDeactivation(planCtx(change(), [managedWf('w1', [STEP])], { step: { status: 'retired' } }));
	assert.deepEqual([retired?.rule, retired?.plan.action, retired?.plan.targetWorkflowId, retired?.plan.targetVersion], ['retired', 'deactivate', 'w1', 'v1']);
	assert.equal(ruleDeactivation(planCtx(change({ change: 'removed' }), [managedWf('w1', [STEP])], null))?.rule, 'removed');
	assert.equal(ruleDeactivation(planCtx(change(), [managedWf('w1', [STEP])], { step: { status: 'active' } })), null);
	// Anything less clear goes to the model: shared, already inactive, or more than one.
	assert.equal(ruleDeactivation(planCtx(change({ change: 'removed' }), [managedWf('w1', [STEP, OTHER])], null)), null);
	assert.equal(ruleDeactivation(planCtx(change({ change: 'removed' }), [managedWf('w1', [STEP], { active: false })], null)), null);
	assert.equal(ruleDeactivation(planCtx(change({ change: 'removed' }), [managedWf('w1', [STEP]), managedWf('w2', [STEP])], null)), null);
});

// ---------------------------------------------------------------- applying with undo

/** A fake n8n API that keeps tags, so a list by tag returns only what carries it. */
function fakeN8n(initial: N8nWorkflow[]) {
	const store = new Map(initial.map((w) => [w.id!, { ...structuredClone(w), tags: w.tags ?? [{ name: MANAGED_TAG }] }]));
	const tagIds = new Map<string, string>();
	let next = 100;
	const calls: string[] = [];
	const api = new N8nApi(async (method, path, body, qs) => {
		calls.push(`${method} ${path}`);
		const id = decodeURIComponent(path.split('/')[2] ?? '');
		if (method === 'GET' && path === '/workflows') {
			const tag = qs?.tags as string | undefined;
			return { data: [...store.values()].filter((w) => !tag || (w.tags ?? []).some((t) => t.name === tag)).map((w) => structuredClone(w)), nextCursor: null };
		}
		if (method === 'GET' && path === '/tags') return { data: [...tagIds].map(([name, tid]) => ({ id: tid, name })) };
		if (method === 'POST' && path === '/tags') {
			const name = (body as { name: string }).name;
			tagIds.set(name, `t${tagIds.size + 1}`);
			return { id: tagIds.get(name), name };
		}
		if (method === 'PUT' && path.endsWith('/tags')) {
			const names = new Map([...tagIds].map(([n, t]) => [t, n]));
			store.get(id)!.tags = (body as Array<{ id: string }>).map((t) => ({ name: names.get(t.id) ?? t.id }));
			return [];
		}
		if (method === 'POST' && path === '/workflows') {
			const wf = { ...(body as N8nWorkflow), id: `d${next++}`, active: false, versionId: 'dv1', tags: [] };
			store.set(wf.id, wf);
			return structuredClone(wf);
		}
		if (method === 'GET') {
			if (!store.has(id)) throw new Error('404');
			return structuredClone(store.get(id));
		}
		if (method === 'PUT') {
			const old = store.get(id)!;
			store.set(id, { ...old, ...(body as N8nWorkflow), versionId: `${old.versionId}+` });
			return structuredClone(store.get(id));
		}
		if (method === 'DELETE') return void store.delete(id);
		if (path.endsWith('/deactivate')) store.get(id)!.active = false;
		else if (path.endsWith('/activate')) store.get(id)!.active = true;
		return {};
	});
	return { api, store, calls };
}

test('An update applied with undo can be taken back exactly once, and only while nobody changed it', async () => {
	const { api, store } = fakeN8n([managedWf('w1', [STEP])]);
	const target = await api.get('w1');
	const answer = { action: 'update', reason: 'Map one more field', targetWorkflowId: 'w1', workflow: { name: 'Workflow w1', nodes: [target.nodes[0], { ...target.nodes[1], parameters: { a: 2 } }], connections: target.connections } };
	const ctx = planCtx(change(), [target], { step: { status: 'active' } });
	const plan = checkPlan(ctx, answer, target);
	assert.equal(plan.ok, true, plan.problems.join('; '));
	const draft = await api.create(draftWorkflow(plan, change(), target, NOW));
	const res = await applyDraft(api, draft.id!, draftHash(draft).hash, { keepUndo: true, now: NOW });
	assert.equal(res.applied, true);
	assert.ok(res.undoId && res.appliedHash);
	assert.equal(contentHash(store.get('w1')!), res.appliedHash);
	const record = store.get(res.undoId)!;
	assert.equal(readUndo(record)?.action, 'update');
	assert.equal(readBinding(record), null, 'an undo record never counts as managed');
	assert.deepEqual(summarizeOthers([...store.values()], 'x:send').map((w) => w.id), [], 'nor as another workflow that serves the step');
	assert.deepEqual(record.tags?.map((t) => t.name), [UNDO_TAG]);
	assert.equal(summarizeWorkflows([...store.values()]).workflows.some((w) => w.id === res.undoId), false);

	await assert.rejects(undoChange(api, res.undoId, 'other'), /does not belong/);
	const undone = await undoChange(api, res.undoId, res.appliedHash);
	assert.deepEqual([undone.undone, undone.action, undone.workflowId], [true, 'update', 'w1']);
	const back = store.get('w1')!;
	assert.deepEqual(back.nodes.find((n) => n.name === 'Map')?.parameters, { a: 1 });
	assert.deepEqual(readBinding(back)?.entities, [STEP]);
	assert.equal(store.has(res.undoId), false);
	await assert.rejects(undoChange(api, res.undoId, res.appliedHash), /404/);
});

test('Undo refuses a workflow that a person changed after the apply', async () => {
	const { api, store } = fakeN8n([managedWf('w1', [STEP])]);
	const plan = checkPlan(planCtx(change(), [managedWf('w1', [STEP])], null), { action: 'deactivate', reason: 'Step retired', targetWorkflowId: 'w1', workflow: null });
	const draft = await api.create(draftWorkflow(plan, change(), await api.get('w1'), NOW));
	const res = await applyDraft(api, draft.id!, draftHash(draft).hash, { keepUndo: true, now: NOW });
	assert.equal(store.get('w1')!.active, false);
	store.get('w1')!.nodes[1].parameters = { a: 9 };
	await assert.rejects(undoChange(api, res.undoId!, res.appliedHash!), /changed after it was applied/);
	assert.equal(store.get('w1')!.active, false);
	store.get('w1')!.nodes[1].parameters = { a: 1 };
	await undoChange(api, res.undoId!, res.appliedHash!);
	assert.equal(store.get('w1')!.active, true, 'undo activates it again');
});

test('Undo of a created workflow removes it; old records are pruned', async () => {
	const { api, store } = fakeN8n([]);
	const runner: N8nWorkflow = { id: 'run1', name: 'Agent: Runner', active: true, nodes: [{ name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: { workflowInputs: { values: [{ name: 'agentUuid' }, { name: 'stepUuid' }] } } }], connections: {} };
	const ctx: PlanContext = { change: change({ change: 'created' }), entity: null, workflows: [], affected: [], credentials: [{ id: 'm1', name: 'roleALPHA MCP', type: 'mcpOAuth2Api' }], nodeTypes: DEFAULT_NODE_TYPES, others: summarizeOthers([runner]), runner: findRunner([runner], 'run1') };
	const plan = checkPlan(ctx, { action: 'create', reason: 'Weekly', targetWorkflowId: null, workflow: null, template: 'schedule', templateValues: { cron: '0 7 * * 1' } });
	assert.equal(plan.ok, true, plan.problems.join('; '));
	assert.equal(classifyRisk(plan), 'template');
	const draft = await api.create(draftWorkflow(plan, ctx.change, null, NOW));
	const res = await applyDraft(api, draft.id!, draftHash(draft).hash, { keepUndo: true, activate: true, now: NOW });
	assert.equal(store.get(draft.id!)!.active, true);
	await undoChange(api, res.undoId!, res.appliedHash!);
	assert.equal(store.has(draft.id!), false);

	const again = await api.create(draftWorkflow(plan, ctx.change, null, NOW));
	const kept = await applyDraft(api, again.id!, draftHash(again).hash, { keepUndo: true, now: NOW });
	assert.deepEqual(await pruneUndo(api, 24, new Date(NOW.getTime() + 3600_000)), { removed: [], kept: 1 });
	assert.deepEqual(await pruneUndo(api, 24, new Date(NOW.getTime() + 25 * 3600_000)), { removed: [kept.undoId], kept: 0 });
});

test('An event template without a Header Auth credential names it as missing', () => {
	const runner: N8nWorkflow = { id: 'run1', name: 'Agent: Runner', active: true, nodes: [], connections: {} };
	const ctx: PlanContext = { change: change({ change: 'created' }), entity: null, workflows: [], affected: [], credentials: [{ id: 'm1', name: 'roleALPHA MCP', type: 'mcpOAuth2Api' }], nodeTypes: DEFAULT_NODE_TYPES, others: summarizeOthers([runner]), runner: findRunner([runner], 'run1') };
	const plan = checkPlan(ctx, { action: 'create', reason: 'On an event', targetWorkflowId: null, workflow: null, template: 'event' });
	assert.equal(plan.ok, true, plan.problems.join('; '));
	assert.deepEqual(plan.missingCredentials, ['httpHeaderAuth']);
	assert.equal(classifyRisk(plan), 'new_credential');
});

// ---------------------------------------------------------------- links and the digest

test('An undo token verifies as undo, and approve tokens stay as they were', () => {
	const t = issueToken(SEAL_KEY, { draftId: 'd1', contentHash: 'h1', approver: 'Ada@Example.com', decision: 'undo' });
	const v = verifyToken(SEAL_KEY, t.token);
	assert.deepEqual([v.valid, v.claims?.decision, v.claims?.approver], [true, 'undo', 'ada@example.com']);
	assert.throws(() => issueToken(SEAL_KEY, { draftId: 'd1', contentHash: 'h1', approver: 'a@b.c', decision: 'delete' as never }), /approve, reject or undo/);
});

test('The digest lists what was applied with undo links and what waits with approve links, escaped', () => {
	const d = buildDigest(
		[
			{ applied: true, undoId: 'u1', appliedHash: 'h1', workflowId: 'w1', entityName: 'Send <offer>', change: 'changed', action: 'deactivate', reason: 'Retired', autoReason: 'Level 3' },
			{ draftId: 'd2', contentHash: 'h2', entityName: 'Plan', change: 'created', action: 'create', reason: 'Free answer', notes: ['set <x>'], applyError: 'Level 3; model from 4' },
			{ entityName: 'Nothing to link' },
		],
		{ approver: 'ada@example.com', approvalUrl: 'https://n8n.example.com/webhook/rolealpha-workflow-approval', sealKey: SEAL_KEY, n8nUrl: 'https://n8n.example.com/', now: NOW },
	);
	assert.deepEqual([d.applied, d.waiting], [1, 1]);
	assert.equal(d.subject, 'Workflows: 1 applied, 1 to approve');
	assert.ok(!d.html.includes('<offer>') && !d.html.includes('<x>'));
	assert.match(d.html, /Send &lt;offer&gt;/);
	assert.match(d.html, /https:\/\/n8n\.example\.com\/workflow\/w1/);
	const tokens = [...d.html.matchAll(/token=(at1\.[A-Za-z0-9_.-]+)/g)].map((m) => verifyToken(SEAL_KEY, m[1], { now: NOW }).claims);
	assert.deepEqual(tokens.map((c) => [c?.draftId, c?.contentHash, c?.decision]), [['u1', 'h1', 'undo'], ['d2', 'h2', 'approve'], ['d2', 'h2', 'reject']]);
	assert.throws(() => buildDigest([], { approver: 'a@b.c', approvalUrl: 'javascript:alert(1)', sealKey: SEAL_KEY }), /http/);
	const nothing = buildDigest([{ applied: true, draftId: 'd9', contentHash: 'h9', entityName: 'Old', action: 'deactivate', activateError: 'n8n <said> no' }], { approver: 'a@b.c', approvalUrl: 'https://x/y', sealKey: SEAL_KEY });
	assert.deepEqual([nothing.applied, nothing.waiting], [1, 0]);
	assert.match(nothing.html, /Nothing to undo/);
	assert.ok(!nothing.html.includes('token=') && !nothing.html.includes('<said>'));
});

// ---------------------------------------------------------------- the node

const runnerWf: N8nWorkflow = { id: 'run1', name: 'Agent: Runner', active: true, nodes: [{ name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: { workflowInputs: { values: [{ name: 'agentUuid' }, { name: 'stepUuid' }, { name: 'stepCustomId' }, { name: 'triggerType' }, { name: 'event' }, { name: 'organisation' }] } } }], connections: {}, tags: [] };

/** The node against the fake n8n and a fake roleALPHA MCP built on a FakeGraph. */
function nodeCtx(params: Record<string, unknown>, opts: { n8n: ReturnType<typeof fakeN8n>; graph?: FakeGraph; answers?: string[]; items?: Array<Record<string, unknown>> }) {
	const g = opts.graph ?? graph();
	const ctx: any = {
		getWorkflowStaticData: () => ({}),
		getInputData: () => (opts.items ?? [{}]).map((json) => ({ json })),
		getNodeParameter: (name: string, i: number, fallback?: unknown) => {
			const v = params[name];
			if (typeof v === 'function') return v(i);
			return name in params ? v : fallback;
		},
		getCredentials: async (type: string) => (type === 'n8nApi' ? { baseUrl: 'https://n8n.example.com/api/v1', apiKey: 'k' } : { key: SEAL_KEY }),
		getNode: () => ({ name: 'test', type: 'test', typeVersion: 1, position: [0, 0], parameters: {}, credentials: { mcpOAuth2Api: { id: 'm1', name: 'roleALPHA MCP' } } }),
		continueOnFail: () => false,
		getInputConnectionData: async () => ({ invoke: async () => ({ content: opts.answers?.shift() ?? '{"action":"none","reason":"x"}' }) }),
		helpers: {
			httpRequestWithAuthentication: async (type: string, req: any) => {
				if (type === 'n8nApi') return (opts.n8n.api as any).request(req.method, req.url.slice('https://n8n.example.com/api/v1'.length), req.body, req.qs);
				const msg = JSON.parse(req.body);
				if (msg.id === undefined) return { statusCode: 202, headers: {}, body: '' };
				const tools: Record<string, (a: any) => Promise<unknown>> = {
					get_entity_details: async (a) => {
						const d = await g.details(a.entityUuid);
						return { uuid: d.uuid, name: d.name, customerId: d.customId, entityTypeName: d.entityType, descJsonb: d.data };
					},
					get_entity_relationships: async (a) => ({ relationships: (await g.relationships(a.entityUuid)).map((r) => ({ relationType: r.type, direction: r.direction, connectedEntityUuid: r.uuid, connectedEntityName: r.name, connectedEntityType: r.entityType })) }),
				};
				let result: unknown = {};
				if (msg.method === 'tools/call') {
					try {
						result = { content: [{ type: 'text', text: JSON.stringify(await tools[msg.params.name](msg.params.arguments)) }] };
					} catch (e) {
						result = { isError: true, content: [{ type: 'text', text: (e as Error).message }] };
					}
				}
				return { statusCode: 200, headers: { 'mcp-session-id': 's1' }, body: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) };
			},
		},
	};
	return ctx;
}

const scheduleAnswer = JSON.stringify({ action: 'create', reason: 'Runs weekly', targetWorkflowId: null, workflow: null, template: 'schedule', templateValues: { cron: '0 7 * * 1' } });
const proposeParams = (over: Record<string, unknown> = {}) => ({ operation: 'propose', endpointUrl: 'https://ra/mcp', organisation: 'org', change: change({ change: 'created' }), maxAttempts: 1, proposeOptions: { runnerWorkflow: 'Agent: Runner' }, ...over });

test('Level 3 on the value stream: a template is applied, activated and leaves an undo link in the digest', async () => {
	const n8n = fakeN8n([runnerWf]);
	const g = graph([[P3, 'APPLIES_TO', STREAM]]);
	const builder = new RoleAlphaWorkflowBuilder();
	const [[proposal]] = await builder.execute.call(nodeCtx(proposeParams(), { n8n, graph: g, answers: [scheduleAnswer] }));
	const p = proposal.json as any;
	assert.equal(p.ok, true, (p.problems ?? []).join('; '));
	assert.deepEqual([p.risk, p.autonomy.level, p.autoApply], ['template', 3, true]);

	const [[made]] = await builder.execute.call(nodeCtx({ operation: 'createDraft', proposal: p, applyWhenAllowed: true }, { n8n }));
	const d = made.json as any;
	assert.deepEqual([d.applied, d.activated, d.workflowId], [true, true, d.draftId]);
	const live = n8n.store.get(d.workflowId)!;
	assert.equal(readBinding(live)?.draft, undefined);
	assert.equal(live.active, true);

	const [[mail]] = await builder.execute.call(nodeCtx({ operation: 'buildDigest', entries: [d], digestApprover: 'ada@example.com', approvalUrl: 'https://n8n.example.com/webhook/x', validHours: 168 }, { n8n }));
	const token = /token=(at1\.[^"&]+)/.exec((mail.json as any).html)![1];
	const [[verified]] = await builder.execute.call(nodeCtx({ operation: 'verifyToken', token }, { n8n }));
	assert.deepEqual([(verified.json as any).decision, (verified.json as any).undoId], ['undo', d.undoId]);
	const [[undone]] = await builder.execute.call(nodeCtx({ operation: 'undo', undoId: (verified.json as any).undoId, appliedHash: (verified.json as any).contentHash }, { n8n }));
	assert.equal((undone.json as any).undone, true);
	assert.equal(n8n.store.has(d.workflowId), false);
});

test('Without a policy, or without Apply When Allowed, the draft waits for approval as before', async () => {
	const builder = new RoleAlphaWorkflowBuilder();
	const n8n = fakeN8n([runnerWf]);
	const [[none]] = await builder.execute.call(nodeCtx(proposeParams(), { n8n, answers: [scheduleAnswer] }));
	assert.deepEqual([(none.json as any).risk, (none.json as any).autonomy.level, (none.json as any).autoApply], ['template', null, false]);

	const allowed = (await builder.execute.call(nodeCtx(proposeParams(), { n8n, graph: graph([[P3, 'APPLIES_TO', STEP]]), answers: [scheduleAnswer] })))[0][0].json as any;
	const [[kept]] = await builder.execute.call(nodeCtx({ operation: 'createDraft', proposal: allowed }, { n8n }));
	assert.equal((kept.json as any).applied, false);
	assert.ok(readBinding(n8n.store.get((kept.json as any).draftId)!)?.draft);

	// A proposal edited on the way is decided again from the draft itself.
	const forged = { ...allowed, autonomy: { level: 2, reason: 'x' } };
	const [[refused]] = await builder.execute.call(nodeCtx({ operation: 'createDraft', proposal: forged, applyWhenAllowed: true }, { n8n }));
	assert.deepEqual([(refused.json as any).applied, (refused.json as any).applyError], [false, 'Autonomy level 2; a change of class "template" runs by itself from level 3']);
});

test('Level 3 does not apply a free model answer; the pass limit holds the rest back', async () => {
	const n8n = fakeN8n([runnerWf]);
	const g = graph([[P3, 'APPLIES_TO', CHAIN], [STREAM, 'HAS_SUBPROCESS', OTHER]]);
	const free = JSON.stringify({ action: 'create', reason: 'Own workflow', targetWorkflowId: null, workflow: { name: 'Own', nodes: [{ name: 'Every day', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, parameters: { rule: { interval: [{ field: 'days' }] } } }, { name: 'Map', type: 'n8n-nodes-base.set', typeVersion: 3.4, parameters: {} }], connections: { 'Every day': { main: [[{ node: 'Map', type: 'main', index: 0 }]] } } } });
	const [[p]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx(proposeParams(), { n8n, graph: g, answers: [free] }));
	assert.deepEqual([(p.json as any).risk, (p.json as any).autoApply], ['model', false]);

	const changes = [STEP, OTHER].map((uuid) => change({ change: 'created', uuid }));
	const params = proposeParams({ change: (i: number) => changes[i], proposeOptions: { runnerWorkflow: 'Agent: Runner', maxAutoChanges: 1 } });
	const out = (await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx(params, { n8n, graph: g, answers: [scheduleAnswer, scheduleAnswer], items: [{}, {}] })))[0].map((o) => o.json as any);
	assert.deepEqual(out.map((o) => o.autoApply), [true, false]);
	assert.match(out[1].autoReason, /limit 1/);
});

test('A retired step: its only workflow is deactivated by rule, at level 3 without asking', async () => {
	const wf = managedWf('w1', [STEP]);
	const n8n = fakeN8n([runnerWf, wf]);
	const g = graph([[P3, 'APPLIES_TO', STREAM]]);
	(g as any).entities[STEP].data.status = 'retired';
	const [[p]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx(proposeParams({ change: change() }), { n8n, graph: g }));
	const plan = p.json as any;
	assert.deepEqual([plan.decidedBy, plan.rule, plan.action, plan.risk, plan.autoApply], ['rule', 'retired', 'deactivate', 'narrowing', true]);
	const [[made]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ operation: 'createDraft', proposal: plan, applyWhenAllowed: true }, { n8n }));
	assert.equal((made.json as any).applied, true);
	assert.equal(n8n.store.get('w1')!.active, false);
	const [[pruned]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ operation: 'pruneUndo', olderThanHours: 1 }, { n8n }));
	assert.deepEqual((pruned.json as any).kept, 1);
});
