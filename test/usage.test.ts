import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectRunUsage, modelsOf, usageOfExecution } from '../lib/usage';
import { N8nApi, type N8nWorkflow } from '../lib/workflows';
import { RoleAlphaWorkflowBuilder } from '../nodes/RoleAlphaWorkflowBuilder/RoleAlphaWorkflowBuilder.node';

const AGENT = '89c11675-2af6-4d16-85f8-c46d6bcd6631';
const runner: N8nWorkflow = {
	id: 'run1',
	name: 'roleALPHA: Runner',
	nodes: [
		{ name: 'Claude', type: '@n8n/n8n-nodes-langchain.lmChatAnthropic', typeVersion: 1.6, position: [0, 0], parameters: { model: { __rl: true, mode: 'id', value: 'claude-opus-5-5' } } },
		{ name: 'Claude Share', type: '@n8n/n8n-nodes-langchain.lmChatAnthropic', typeVersion: 1.6, position: [0, 0], parameters: { model: { __rl: true, mode: 'id', value: 'claude-haiku-5-5' } } },
	],
	connections: {},
};

/** An execution as the n8n API returns it with includeData, shaped like a real run of the runner. */
const execution = (id: string, opts: { status?: string; started?: boolean; calls?: Array<[string, number, number]> } = {}) => {
	const runData: Record<string, unknown[]> = {
		'Start Run': [{ data: { main: [[{ json: opts.started === false ? { started: false, code: 'agent_budget_erschoepft' } : { started: true, agentUuid: AGENT.toUpperCase(), agentName: 'PR', runId: id } }]] } }],
	};
	for (const [node, i, o] of opts.calls ?? [['Claude Share', 2124, 471], ['Claude', 5000, 800], ['Claude', 6000, 900]]) {
		(runData[node] ??= []).push({ data: { ai_languageModel: [[{ json: { response: { generations: [] }, tokenUsage: { promptTokens: i, completionTokens: o, totalTokens: i + o } } }]] } });
	}
	return { id, status: opts.status ?? 'success', stoppedAt: '2026-12-01T09:42:19.069Z', data: { resultData: { runData } } };
};

test('The usage of a run: all model calls, the agent and run of its run token, the model with the most tokens', () => {
	const models = modelsOf(runner);
	assert.deepEqual(models, { Claude: 'claude-opus-5-5', 'Claude Share': 'claude-haiku-5-5' });
	const u = usageOfExecution(execution('95628'), models)!;
	assert.deepEqual([u.agentUuid, u.runId, u.model, u.inputTokens, u.outputTokens, u.calls], [AGENT, '95628', 'claude-opus-5-5', 13124, 2171, 3]);
	assert.equal(usageOfExecution(execution('1', { started: false }), models), null, 'no run token, nothing to report');
	assert.equal(usageOfExecution(execution('2', { calls: [] }), models), null, 'no model call, nothing to report');
});

function fakeApi(executions: Array<ReturnType<typeof execution>>) {
	const calls: Array<Record<string, unknown>> = [];
	const api = new N8nApi(async (method, path, _body, qs) => {
		if (method === 'GET' && path === '/executions') {
			calls.push(qs ?? {});
			const sorted = [...executions].sort((a, b) => Number(b.id) - Number(a.id)).slice(0, Number(qs?.limit ?? 100));
			return { data: qs?.includeData === 'true' ? sorted : sorted.map(({ data: _d, ...rest }) => rest), nextCursor: null };
		}
		if (method === 'GET' && path === '/workflows') return { data: [runner], nextCursor: null };
		if (method === 'GET' && path === '/workflows/run1') return runner;
		throw new Error(`unexpected ${method} ${path}`);
	});
	return { api, calls };
}

test('Usage is collected once per execution, in order, and waits for a run still going', async () => {
	const { api } = fakeApi([execution('10'), execution('11'), execution('12', { status: 'running' }), execution('13')]);
	const first = await collectRunUsage(api, runner, undefined);
	assert.deepEqual([first.started, first.cursor, first.usage.length], [true, '13', 0], 'the first run starts now');
	const res = await collectRunUsage(api, runner, '9');
	assert.deepEqual(res.usage.map((u) => u.executionId), ['10', '11']);
	assert.deepEqual([res.cursor, res.waiting], ['11', true], 'the run still going holds the cursor');
	const again = await collectRunUsage(api, runner, res.cursor);
	assert.deepEqual(again.usage, [], 'nothing twice');
});

test('Collect Run Usage keeps its cursor in the workflow and finds the runner by name', async () => {
	const { api } = fakeApi([execution('20'), execution('21', { status: 'error' })]);
	const staticData: Record<string, unknown> = {};
	const ctx = (params: Record<string, unknown>) =>
		({
			getInputData: () => [{ json: {} }],
			getNodeParameter: (name: string, _i: number, fallback?: unknown) => (name in params ? params[name] : fallback),
			getWorkflowStaticData: () => staticData,
			getCredentials: async () => ({ baseUrl: 'https://n8n.example.org/api/v1', apiKey: 'k' }),
			getNode: () => ({ name: 'Usage', type: 'x', typeVersion: 1, position: [0, 0], parameters: {} }),
			continueOnFail: () => false,
			helpers: { httpRequestWithAuthentication: async (_t: string, req: any) => (api as any).request(req.method, req.url.slice('https://n8n.example.org/api/v1'.length), req.body, req.qs) },
		}) as any;
	const [[...none]] = await new RoleAlphaWorkflowBuilder().execute.call(ctx({ operation: 'collectRunUsage', usageRunner: 'roleALPHA: Runner' }));
	assert.deepEqual([none.length, staticData.usageCursor], [0, '21']);
	staticData.usageCursor = '19';
	const [out] = await new RoleAlphaWorkflowBuilder().execute.call(ctx({ operation: 'collectRunUsage', usageRunner: 'roleALPHA: Runner' }));
	assert.deepEqual(out.map((o) => (o.json as any).executionId), ['20', '21'], 'a failed run is counted too');
	assert.equal(staticData.usageCursor, '21');
	await assert.rejects(new RoleAlphaWorkflowBuilder().execute.call(ctx({ operation: 'collectRunUsage', usageRunner: 'nope' })), /No workflow named or with the ID "nope"/);
});
