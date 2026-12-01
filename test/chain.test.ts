import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkChain, getValueStream, listValueStreams, normalizeRoutes, servingWorkflows, valueStreamsOf, type ValueStream } from '../lib/chain';
import { markerNode, MANAGED_TAG, N8nApi, type N8nWorkflow } from '../lib/workflows';
import { RoleAlphaWorkflowBuilder } from '../nodes/RoleAlphaWorkflowBuilder/RoleAlphaWorkflowBuilder.node';
import { FakeGraph } from './fixtures';

const CHAIN = 'v5000000-0000-4000-8000-000000000000';
const STREAM = 'v5000000-0000-4000-8000-000000000001';
const A = 's5000000-0000-4000-8000-00000000000a';
const B = 's5000000-0000-4000-8000-00000000000b';
const GATE = 's5000000-0000-4000-8000-00000000000c';
const C = 's5000000-0000-4000-8000-00000000000d';
const D = 's5000000-0000-4000-8000-00000000000e';
const D1 = 's5000000-0000-4000-8000-00000000000f';
const OLD = 's5000000-0000-4000-8000-000000000010';
const R_WRITE = 'r5000000-0000-4000-8000-000000000001';
const R_DECIDE = 'r5000000-0000-4000-8000-000000000002';
const R_REPORT = 'r5000000-0000-4000-8000-000000000003';
const R_EMPTY = 'r5000000-0000-4000-8000-000000000004';
const AGENT = 'a5000000-0000-4000-8000-000000000001';
const SLEEPY = 'a5000000-0000-4000-8000-000000000002';
const ADA = 'u5000000-0000-4000-8000-000000000001';
const BOT = 'u5000000-0000-4000-8000-000000000002';
const SYS = 'e5000000-0000-4000-8000-000000000001';

/**
 * A generic value stream, no system named on purpose: write → review → decide (gate) → send,
 * and a weekly report grouped below. "case" stands for whatever object the tenant's system holds.
 */
function graph(extra: Array<[string, string, string] | [string, string, string, Record<string, unknown>]> = [], over: Record<string, { name: string; type: string; customId?: string | null; data?: Record<string, unknown> }> = {}) {
	return new FakeGraph(
		{
			[CHAIN]: { name: 'Sales', type: 'Value Creation', customId: 'x:chain', data: { subtype: 'value_chain' } },
			[STREAM]: { name: 'Offers', type: 'Value Creation', customId: 'x:offers', data: { subtype: 'process', status: 'active' } },
			[A]: { name: 'Write', type: 'Value Creation', customId: 'x:write', data: { subtype: 'subprocess', frequency: 'event_driven' } },
			[B]: { name: 'Review', type: 'Value Creation', customId: 'x:review', data: { subtype: 'subprocess', frequency: 'event_driven' } },
			[GATE]: { name: 'Decide', type: 'Value Creation', customId: 'x:decide', data: { subtype: 'gate', kriterien: 'go = send' } },
			[C]: { name: 'Send', type: 'Value Creation', customId: 'x:send', data: { subtype: 'subprocess', frequency: 'event_driven' } },
			[D]: { name: 'Follow-up', type: 'Value Creation', customId: 'x:follow', data: { subtype: 'subprocess' } },
			[D1]: { name: 'Weekly report', type: 'Value Creation', customId: 'x:report', data: { subtype: 'activity', frequency: 'weekly' } },
			[OLD]: { name: 'Old step', type: 'Value Creation', customId: 'x:old', data: { subtype: 'subprocess', status: 'retired' } },
			[R_WRITE]: { name: 'Writer', type: 'Roles', data: { subtype: 'role' } },
			[R_DECIDE]: { name: 'Approver', type: 'Roles', data: { subtype: 'role' } },
			[R_REPORT]: { name: 'Reporting', type: 'Roles', data: { subtype: 'role' } },
			[R_EMPTY]: { name: 'Nobody', type: 'Roles', data: { subtype: 'role' } },
			[AGENT]: { name: 'Writer agent', type: 'AI Agents', data: { status: 'active' } },
			[SLEEPY]: { name: 'Paused agent', type: 'AI Agents', data: { status: 'draft' } },
			[ADA]: { name: 'Ada', type: 'Persons', data: { email: 'ada@example.com' } },
			[BOT]: { name: 'No mail', type: 'Persons', data: {} },
			[SYS]: { name: 'Case system', type: 'EA', data: { eaType: 'application' } },
			...over,
		},
		[
			[CHAIN, 'HAS_SUBPROCESS', STREAM],
			// Children on purpose in the wrong order: the chain orders them by DEPENDS_ON.
			[STREAM, 'HAS_SUBPROCESS', C],
			[STREAM, 'HAS_SUBPROCESS', GATE],
			[STREAM, 'HAS_SUBPROCESS', B],
			[STREAM, 'HAS_SUBPROCESS', A],
			[STREAM, 'HAS_SUBPROCESS', D],
			[STREAM, 'HAS_SUBPROCESS', OLD],
			[D, 'HAS_SUBPROCESS', D1],
			[B, 'DEPENDS_ON', A],
			[GATE, 'DEPENDS_ON', B],
			[C, 'DEPENDS_ON', GATE, { ausgang: 'go' }],
			[D, 'DEPENDS_ON', C],
			[R_WRITE, 'RESPONSIBLE_FOR', A],
			[R_WRITE, 'RESPONSIBLE_FOR', B],
			[R_WRITE, 'RESPONSIBLE_FOR', C],
			[R_DECIDE, 'DECIDES_ON', GATE],
			[R_REPORT, 'RESPONSIBLE_FOR', D1],
			[AGENT, 'AGENT_FULFILLS_ROLE', R_WRITE],
			[ADA, 'EXECUTES', R_DECIDE],
			[ADA, 'EXECUTES', R_REPORT],
			[GATE, 'SUPPORTED_BY', SYS, { ausgang: 'case:approved' }],
			[C, 'SUPPORTED_BY', SYS, { eingang: 'case:approved' }],
			...extra,
		],
	);
}

const ROUTES = normalizeRoutes([
	{ collection: 'case', status: 'draft', step_custom_id: 'x:write', action: null },
	{ json: { source: 'case', state: 'review', step: 'x:review' } },
	{ event: 'case:waiting', step: 'x:decide', action: 'card' },
	{ collection: 'case', status: 'idea', step_custom_id: null, action: 'card' },
]);

// ---------------------------------------------------------------- the chain in roleALPHA

test('A value stream is read as a chain: steps in order, gates with outcomes, roles, holders, systems', async () => {
	const s = await getValueStream(graph(), STREAM);
	assert.deepEqual(s.root, { uuid: STREAM, name: 'Offers', customId: 'x:offers', subtype: 'process' });
	assert.deepEqual(s.steps.map((x) => x.name), ['Write', 'Review', 'Decide', 'Send', 'Follow-up', 'Weekly report', 'Old step']);
	const gate = s.steps.find((x) => x.uuid === GATE)!;
	assert.equal(gate.isGate, true);
	assert.deepEqual(gate.successors, [{ uuid: C, name: 'Send', outcome: 'go' }]);
	assert.deepEqual(gate.deciding.map((r) => [r.name, r.holders.map((h) => [h.name, h.kind, h.available])]), [['Approver', [['Ada', 'person', true]]]]);
	assert.deepEqual(gate.systems, [{ uuid: SYS, name: 'Case system', entry: null, exit: 'case:approved' }]);
	const follow = s.steps.find((x) => x.uuid === D)!;
	assert.deepEqual([follow.isGrouping, s.steps.find((x) => x.uuid === D1)!.depth], [true, 2]);
	assert.equal(s.steps.find((x) => x.uuid === OLD)!.retired, true);
	assert.equal(s.truncated, false);
	assert.equal((await getValueStream(graph(), STREAM, { maxSteps: 3 })).truncated, true);
});

test('The value streams of a tenant, and the ones above a step', async () => {
	const { roots } = await listValueStreams(graph());
	assert.deepEqual(roots.map((r) => r.uuid), [STREAM]);
	assert.deepEqual(await valueStreamsOf(graph(), [D1, A]), [STREAM]);
	const noStream = new FakeGraph({ [A]: { name: 'Loose', type: 'Value Creation', data: { subtype: 'subprocess' } } }, []);
	assert.deepEqual(await valueStreamsOf(noStream, [A]), []);
});

// ---------------------------------------------------------------- what n8n runs

test('Route rows come from any store, with any column names', () => {
	assert.deepEqual(ROUTES, [
		{ event: 'case:draft', step: 'x:write', action: 'run' },
		{ event: 'case:review', step: 'x:review', action: 'run' },
		{ event: 'case:waiting', step: 'x:decide', action: 'decide' },
	]);
	assert.deepEqual(normalizeRoutes(null), []);
});

const wf = (id: string, name: string, nodes: N8nWorkflow['nodes'], extra: Partial<N8nWorkflow> = {}): N8nWorkflow => ({ id, name, active: true, nodes, connections: {}, ...extra });
const hook = (path: string) => ({ name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0] as [number, number], parameters: { path, note: path } });

test('Workflows serve a step when bound to it or naming its custom ID; undo records never', () => {
	const steps = [{ uuid: C, customId: 'x:send' }, { uuid: A, customId: 'x:write' }];
	const raw = [
		wf('m1', 'Managed', [hook('a'), markerNode({ managed: true, entities: [C] })]),
		wf('h1', 'By hand', [hook('x:write')]),
		wf('h2', 'Longer ID', [hook('x:write-later')]),
		wf('d1', 'Draft: new', [markerNode({ managed: true, entities: [A], draft: { action: 'create', targetWorkflowId: null, targetVersion: null, entityUuid: A, change: 'created', contentHash: 'h', reason: 'r' } })], { active: false }),
		wf('u1', 'Undo: old', [hook('x:write'), { name: 'roleALPHA undo', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, 0], parameters: { content: 'rolealpha-undo:{"action":"update","workflowId":"h1","appliedHash":"x"}' } }], { active: false }),
	];
	assert.deepEqual(servingWorkflows(raw, steps).map((w) => [w.id, w.managed, w.draft, w.steps]), [
		['m1', true, false, [C]],
		['h1', false, false, [A]],
		['d1', false, true, [A]],
	]);
});

// ---------------------------------------------------------------- the check

const run = (s: ValueStream, extra: Parameters<typeof checkChain>[1] = {}) => checkChain(s, { routes: ROUTES, ...extra });
const codes = (check: ReturnType<typeof checkChain>, uuid: string) => check.steps.find((x) => x.uuid === uuid)!.gaps.map((g) => g.code);

test('A covered chain: routes, a decision request, the scheduler; a modelled hand-over still needs a route', async () => {
	const check = run(await getValueStream(graph(), STREAM));
	const step = (uuid: string) => check.steps.find((x) => x.uuid === uuid)!;
	assert.deepEqual(step(A).entries, [{ kind: 'route', detail: 'case:draft' }]);
	assert.deepEqual(step(A).executors, ['Writer agent']);
	assert.deepEqual(step(GATE).entries, [{ kind: 'decision', detail: 'case:waiting' }]);
	assert.deepEqual([step(GATE).kind, step(GATE).executors, step(GATE).next], ['gate', ['Ada'], ['go → Send']]);
	assert.deepEqual(step(D1).entries, [{ kind: 'schedule', detail: 'weekly' }]);
	assert.deepEqual([step(D).kind, step(OLD).kind], ['group', 'retired']);
	// The exit of the gate is the entry of Send: the hand-over is proven, but nothing routes that event yet.
	assert.deepEqual(step(C).entries, [{ kind: 'handover', detail: 'Decide: case:approved' }]);
	assert.deepEqual(codes(check, C), ['event_not_routed']);
	assert.deepEqual([check.ok, check.errors, check.warnings], [false, 1, 0]);

	const routed = run(await getValueStream(graph(), STREAM), { routes: [...ROUTES, { event: 'case:approved', step: 'x:send', action: 'run' }] });
	assert.deepEqual([routed.ok, routed.errors, routed.warnings], [true, 0, 0]);
	assert.match(routed.report, /✅ fully covered/);
});

test('Every gap is named per step', async () => {
	const g = graph(
		[
			[R_EMPTY, 'RESPONSIBLE_FOR', D1],
			[SLEEPY, 'AGENT_FULFILLS_ROLE', R_EMPTY],
			[BOT, 'EXECUTES', R_EMPTY],
		],
		{
			// The report step loses its weekly rhythm and its people; the gate loses its decider's address.
			[D1]: { name: 'Weekly report', type: 'Value Creation', customId: 'x:report', data: { subtype: 'activity', frequency: 'event_driven' } },
			[ADA]: { name: 'Ada', type: 'Persons', data: {} },
		},
	);
	const s = await getValueStream(g, STREAM);
	// No edge with an outcome out of the gate, and no route for Review.
	s.steps.find((x) => x.uuid === GATE)!.successors[0].outcome = null;
	const check = run(s, { routes: ROUTES.filter((r) => r.step !== 'x:review').concat([{ event: 'case:gone', step: 'x:old', action: 'run' }]) });
	assert.deepEqual(codes(check, B), ['handover_unverified']);
	assert.deepEqual(codes(check, GATE), ['no_deciding_person', 'outcomes_not_modelled']);
	assert.deepEqual(codes(check, D1), ['no_entry', 'no_executor']);
	assert.match(check.steps.find((x) => x.uuid === D1)!.gaps[1].message, /Not available: Ada, Paused agent, No mail/);
	assert.deepEqual(codes(check, OLD), ['route_to_retired']);
	assert.equal(check.ok, false);
});

test('Hand-built, inactive and waiting workflows, a route without agents, a gate nobody is asked about', async () => {
	const s = await getValueStream(graph([], { [AGENT]: { name: 'Writer agent', type: 'AI Agents', data: { status: 'retired' } } }), STREAM);
	const workflows = [
		{ id: 'h1', name: 'Send by hand', active: true, managed: false, draft: false, steps: [C] },
		{ id: 'i1', name: 'Old review', active: false, managed: true, draft: false, steps: [B] },
		{ id: 'd1', name: 'Draft: write', active: false, managed: false, draft: true, steps: [A] },
	];
	const check = run(s, { routes: ROUTES.filter((r) => r.step !== 'x:decide'), workflows });
	assert.deepEqual(codes(check, C), ['event_not_routed', 'unbound_workflow', 'no_executor']);
	assert.deepEqual(codes(check, B), ['inactive_workflow', 'no_executor']);
	assert.deepEqual(codes(check, A), ['draft_waiting', 'no_executor']);
	assert.deepEqual(codes(check, GATE), ['gate_not_requested']);
	const persons = run(await getValueStream(graph([[ADA, 'EXECUTES', R_WRITE]], { [AGENT]: { name: 'Writer agent', type: 'AI Agents', data: { status: 'retired' } } }), STREAM));
	assert.deepEqual(codes(persons, A), ['route_without_agent']);
});

test('An empty value stream and an empty model are gaps too, and the report speaks German', async () => {
	const empty = new FakeGraph({ [STREAM]: { name: 'Leer', type: 'Value Creation', customId: 'x:leer', data: { subtype: 'process' } } }, []);
	const check = checkChain(await getValueStream(empty, STREAM), { language: 'de' });
	assert.deepEqual([check.ok, check.gaps.map((g) => g.code)], [false, ['no_steps']]);
	assert.match(check.report, /## Kette: Leer \(x:leer\)/);
	assert.match(check.report, /Der Wertstrom hat keine Schritte/);
	const de = checkChain(await getValueStream(graph(), STREAM), { routes: ROUTES, language: 'de' });
	assert.match(de.report, /Laut roleALPHA startet „Case system“ ihn bei „case:approved“/);
	assert.match(de.report, /\*\*Decide\*\* `x:decide` ◆: Start Entscheidungsanfrage case:waiting · Ausführung Ada · Weiter go → Send/);
});

// ---------------------------------------------------------------- the node

function fakeN8n(initial: N8nWorkflow[]) {
	const store = new Map(initial.map((w) => [w.id!, structuredClone(w)]));
	return new N8nApi(async (method, path) => {
		if (method === 'GET' && path === '/workflows') return { data: [...store.values()], nextCursor: null };
		throw new Error(`unexpected ${method} ${path}`);
	});
}

function nodeCtx(params: Record<string, unknown>, g: FakeGraph, n8n: N8nApi) {
	return {
		getWorkflowStaticData: () => ({}),
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name: string, _i: number, fallback?: unknown) => (name in params ? params[name] : fallback),
		getCredentials: async () => ({ baseUrl: 'https://n8n.example.com/api/v1', apiKey: 'k' }),
		getNode: () => ({ name: 'test', type: 'test', typeVersion: 1, position: [0, 0], parameters: {} }),
		continueOnFail: () => false,
		helpers: {
			httpRequestWithAuthentication: async (type: string, req: any) => {
				if (type === 'n8nApi') return (n8n as any).request(req.method, req.url.slice('https://n8n.example.com/api/v1'.length), req.body, req.qs);
				const msg = JSON.parse(req.body);
				if (msg.id === undefined) return { statusCode: 202, headers: {}, body: '' };
				const tools: Record<string, (a: any) => Promise<unknown>> = {
					get_entity_details: async (a) => {
						const d = await g.details(a.entityUuid);
						return { uuid: d.uuid, name: d.name, customerId: d.customId, entityTypeName: d.entityType, descJsonb: d.data };
					},
					get_entity_relationships: async (a) => ({ relationships: (await g.relationships(a.entityUuid)).map((r) => ({ relationType: r.type, direction: r.direction, connectedEntityUuid: r.uuid, connectedEntityName: r.name, connectedEntityType: r.entityType, attributes: r.attributes ?? null })) }),
					search_entities: async (a) => ({ results: (await g.search(a.query)).map((h) => ({ uuid: h.uuid, name: h.name, customerId: h.customId, entityType: h.entityType })) }),
					list_entities: async () => ({ entities: (await g.list!('process')).entities.map((e) => ({ uuid: e.uuid, name: e.name, type: 'process' })), hasMore: false, nextOffset: null }),
				};
				const result = msg.method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify(await tools[msg.params.name](msg.params.arguments)) }] } : {};
				return { statusCode: 200, headers: { 'mcp-session-id': 's1' }, body: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) };
			},
		},
	} as any;
}

test('Check Chain: by custom ID, for every value stream, or only those the changes touch', async () => {
	const g = graph();
	const n8n = fakeN8n([wf('m1', 'Send', [hook('a'), markerNode({ managed: true, entities: [C] })], { tags: [{ name: MANAGED_TAG }] })]);
	const base = { operation: 'checkChain', endpointUrl: 'https://ra/mcp', organisation: 'org', routes: ROUTES, chainOptions: { language: 'de' } };
	const [[byId]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: 'x:offers' }, g, n8n));
	const res = byId.json as any;
	assert.equal(res.valueStream.uuid, STREAM);
	assert.deepEqual(res.steps.find((s: any) => s.uuid === C).entries.map((e: any) => e.kind), ['workflow', 'handover']);
	assert.match(res.report, /## Kette: Offers/);

	const all = (await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: '' }, g, n8n)))[0];
	assert.deepEqual(all.map((o) => (o.json as any).valueStream.uuid), [STREAM]);

	const touched = (await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: '', chainChanges: { changes: [{ change: 'changed', uuid: D1, entityType: 'process', name: 'x', relationships: [], workflows: [] }] } }, g, n8n)))[0];
	assert.deepEqual(touched.map((o) => (o.json as any).valueStream.uuid), [STREAM]);
	const none = (await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: '', chainChanges: { changes: [] } }, g, n8n)))[0];
	assert.deepEqual(none, []);

	const empty = new FakeGraph({}, []);
	const [[nothing]] = await new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: '' }, empty, n8n));
	assert.match((nothing.json as any).report, /kein Wertstrom/);
	await assert.rejects(new RoleAlphaWorkflowBuilder().execute.call(nodeCtx({ ...base, valueStreams: 'x:missing' }, g, n8n)), /No value stream with custom ID "x:missing"/);
});
