import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { applyKit, approvalUrl, KIT_PARTS, KIT_TAG, kitHash, kitWorkflow, planKit, readKit, type KitConfig } from '../lib/kit';
import { PACKAGE_VERSION } from '../lib/version';
import { N8nApi, readBinding, type N8nWorkflow } from '../lib/workflows';
import { RoleAlphaSetup } from '../nodes/RoleAlphaSetup/RoleAlphaSetup.node';

const CREDS = {
	mcpOAuth2Api: { id: 'c-mcp', name: 'roleALPHA MCP' },
	n8nApi: { id: 'c-n8n', name: 'n8n API' },
	approvalSealApi: { id: 'c-seal', name: 'Approval Seal' },
	smtp: { id: 'c-smtp', name: 'SMTP' },
	anthropicApi: { id: 'c-ai', name: 'Anthropic' },
};

const cfg = (over: Partial<KitConfig> = {}): KitConfig => ({
	organisation: 'Example Org',
	endpointUrl: 'https://rolealpha.app/api/mcp',
	n8nUrl: 'https://n8n.example.org/',
	mailFrom: 'n8n@example.org',
	governingStep: 'automation:workflow-changes',
	codeGoverningStep: 'automation:workflow-code-changes',
	language: 'de',
	credentials: CREDS,
	model: { provider: 'anthropic', name: 'claude-opus-5-5' },
	runnerWorkflow: 'Agent: Runner',
	internalHosts: ['n8n.example.org', 'crm-db'],
	routesTableId: null,
	chainSchedule: '30 5 * * *',
	version: '9.9.9',
	...over,
});

const node = (wf: N8nWorkflow, name: string) => wf.nodes.find((n) => n.name === name) as any;
const settings = (wf: N8nWorkflow) => Object.fromEntries(node(wf, 'Settings').parameters.assignments.assignments.map((a: any) => [a.name, a.value]));
const targets = (wf: N8nWorkflow, from: string) => (wf.connections[from]?.main ?? []).flat().map((c) => c.node);

/** A fake n8n API with tags, activation and archived workflows. */
function fakeN8n(initial: N8nWorkflow[] = [], opts: { failActivation?: string[] } = {}) {
	const store = new Map(initial.map((w) => [w.id!, structuredClone(w)]));
	const tagIds = new Map<string, string>();
	let next = 1;
	const api = new N8nApi(async (method, path, body, qs) => {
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
			const wf = { ...structuredClone(body as N8nWorkflow), id: `w${next++}`, active: false, tags: [] };
			store.set(wf.id, wf);
			return structuredClone(wf);
		}
		if (method === 'GET') {
			if (!store.has(id)) throw new Error('404');
			return structuredClone(store.get(id));
		}
		if (method === 'PUT') {
			store.set(id, { ...store.get(id)!, ...structuredClone(body as N8nWorkflow) });
			return structuredClone(store.get(id));
		}
		if (path.endsWith('/activate')) {
			if (opts.failActivation?.includes(id)) throw new Error('Workflow has issues: credentials missing');
			store.get(id)!.active = true;
		}
		if (path.endsWith('/deactivate')) store.get(id)!.active = false;
		return {};
	});
	return { api, store };
}

// ---------------------------------------------------------------- one workflow

test('The package version is the one in package.json', () => {
	const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
	assert.equal(PACKAGE_VERSION, pkg.version);
});

test('Every template is filled in for this installation: settings, credentials, model, addresses', () => {
	for (const part of KIT_PARTS) {
		const { workflow, missing } = kitWorkflow(part, cfg(), { chains: 'w-chains' });
		assert.deepEqual(missing, [], part);
		for (const n of workflow.nodes) for (const c of Object.values((n.credentials ?? {}) as Record<string, { id: string }>)) assert.ok(c.id.startsWith('c-'), `${part}: ${n.name}`);
		assert.ok(!JSON.stringify(workflow).includes('Your organisation'), part);
		assert.equal(settings(workflow).organisation, 'Example Org');
	}
	const follow = kitWorkflow('follow', cfg(), { chains: 'w-chains' }).workflow;
	assert.equal(settings(follow).approvalUrl, 'https://n8n.example.org/webhook/rolealpha-workflow-approval');
	assert.equal(settings(follow).n8nUrl, 'https://n8n.example.org');
	assert.deepEqual(node(follow, 'Propose').parameters.proposeOptions, { runnerWorkflow: 'Agent: Runner', internalHosts: 'n8n.example.org, crm-db' });
	assert.equal(node(follow, 'Claude').parameters.model.value, 'claude-opus-5-5');
	assert.equal(node(follow, 'Check the chains').parameters.workflowId.value, 'w-chains');
	assert.equal(approvalUrl(cfg()), settings(follow).approvalUrl);
	const chains = kitWorkflow('chains', cfg()).workflow;
	assert.equal(settings(chains).language, 'de');
	assert.equal(node(chains, 'Every morning').parameters.rule.interval[0].expression, '30 5 * * *');
});

test('Without a route table the check knows no routes; without the chain workflow nothing calls it', () => {
	const none = kitWorkflow('chains', cfg()).workflow;
	assert.equal(node(none, 'Routes'), undefined);
	assert.deepEqual(targets(none, 'Settings'), ['Check chains']);
	assert.equal(node(none, 'Check chains').parameters.routes, '={{ [] }}');
	const table = kitWorkflow('chains', cfg({ routesTableId: 'dt1' })).workflow;
	assert.equal(node(table, 'Routes').parameters.dataTableId.value, 'dt1');
	assert.deepEqual(targets(table, 'Settings'), ['Routes']);
	const alone = kitWorkflow('follow', cfg()).workflow;
	assert.equal(node(alone, 'Check the chains'), undefined);
	assert.ok(!targets(alone, 'Detect changes').includes('Any changes?'));
});

test('An OpenAI model replaces the Anthropic one, connection included; a missing credential is named', () => {
	const { workflow, missing } = kitWorkflow('follow', cfg({ model: { provider: 'openai', name: 'gpt-x' } }), { chains: 'c' });
	assert.equal(node(workflow, 'Claude'), undefined);
	const m = node(workflow, 'Model');
	assert.deepEqual([m.type, m.parameters.model.value], ['@n8n/n8n-nodes-langchain.lmChatOpenAi', 'gpt-x']);
	assert.deepEqual(workflow.connections.Model, { ai_languageModel: [[{ node: 'Propose', type: 'ai_languageModel', index: 0 }]] });
	assert.deepEqual(missing, ['openAiApi']);
});

// ---------------------------------------------------------------- setting it up

test('Set Up creates the three workflows in order, wires them, tags and activates them; again changes nothing', async () => {
	const { api, store } = fakeN8n();
	const res = await applyKit(api, cfg());
	assert.deepEqual(res.map((r) => [r.part, r.action, r.active]), [['chains', 'create', true], ['approve', 'create', true], ['follow', 'create', true]]);
	const [chains, approve, follow] = res.map((r) => store.get(r.workflowId!)!);
	assert.equal(node(follow, 'Check the chains').parameters.workflowId.value, chains.id);
	for (const wf of [chains, approve, follow]) {
		assert.deepEqual(wf.tags?.map((t) => t.name), [KIT_TAG]);
		assert.deepEqual([readKit(wf)?.version, readKit(wf)?.hash], ['9.9.9', kitHash(wf)]);
		assert.equal(readBinding(wf), null, 'a kit workflow is not managed by the builder');
	}
	assert.deepEqual(res[1].urls, ['https://n8n.example.org/webhook/rolealpha-workflow-approval']);

	const again = await applyKit(api, cfg());
	assert.deepEqual(again.map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
	assert.equal(store.size, 3);
});

test('A new package version updates in place and keeps node and webhook IDs', async () => {
	const { api, store } = fakeN8n();
	const first = await applyKit(api, cfg());
	const approveId = first[1].workflowId!;
	const before = store.get(approveId)!.nodes.find((n) => n.name === 'Approval link')!;
	const res = await applyKit(api, cfg({ version: '10.0.0' }));
	assert.deepEqual(res.map((r) => r.action), ['update', 'update', 'update']);
	assert.equal(store.size, 3);
	const after = store.get(approveId)!.nodes.find((n) => n.name === 'Approval link')!;
	assert.deepEqual([after.id, after.webhookId], [before.id, before.webhookId]);
	assert.equal(readKit(store.get(approveId)!)?.version, '10.0.0');
});

test('A workflow changed by hand is kept, or replaced with a backup when asked', async () => {
	const { api, store } = fakeN8n();
	const first = await applyKit(api, cfg());
	const followId = first[2].workflowId!;
	store.get(followId)!.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts = 3;
	const kept = await applyKit(api, cfg({ version: '10.0.0' }));
	assert.equal(kept[2].action, 'keep_changed');
	assert.equal(store.get(followId)!.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts, 3);

	const replaced = await applyKit(api, cfg({ version: '10.0.0' }), { overwriteChanged: true });
	assert.equal(replaced[2].action, 'update');
	const copy = store.get(replaced[2].backupId!)!;
	assert.match(copy.name, /^Backup: /);
	assert.deepEqual([readKit(copy), readBinding(copy), copy.active], [null, null, false]);
	assert.equal(copy.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts, 3);
	assert.equal(store.get(followId)!.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts, 2);
});

const handImported = (): N8nWorkflow => {
	const wf = kitWorkflow('approve', cfg()).workflow;
	return { ...wf, id: 'old1', name: 'roleALPHA: Approve workflow drafts', active: true, nodes: wf.nodes };
};

test('A workflow imported by hand on the same path is a conflict, unless Setup may adopt it', async () => {
	const { api, store } = fakeN8n([handImported()]);
	const plan = planKit([...store.values()], cfg());
	assert.deepEqual(plan.map((s) => s.action), ['create', 'conflict', 'create']);
	assert.match(plan[1].reason, /same name/);
	const res = await applyKit(api, cfg());
	assert.equal(res[1].action, 'conflict');
	assert.equal(readKit(store.get('old1')!), null, 'nothing taken over');

	const adopted = await applyKit(api, cfg(), { adoptExisting: true });
	assert.equal(adopted[1].action, 'update');
	assert.equal(adopted[1].workflowId, 'old1');
	assert.equal(readKit(store.get('old1')!)?.part, 'approve');
	const copy = store.get(adopted[1].backupId!)!;
	assert.ok(copy.nodes.filter((n) => n.type === 'n8n-nodes-base.webhook').every((n) => n.disabled === true), 'the copy does not compete for the webhook path');
});

test('Only some parts: the others are not touched, and Follow still finds Check the chains', async () => {
	const { api, store } = fakeN8n();
	const chainsOnly = await applyKit(api, cfg(), { parts: ['chains'] });
	assert.deepEqual(chainsOnly.map((r) => r.part), ['chains']);
	assert.equal(store.size, 1);
	const follow = await applyKit(api, cfg(), { parts: ['follow'] });
	assert.equal(node(store.get(follow[0].workflowId!)!, 'Check the chains').parameters.workflowId.value, chainsOnly[0].workflowId);
});

test('An activation n8n refuses is reported, the rest goes on', async () => {
	const { api } = fakeN8n([], { failActivation: ['w2'] });
	const res = await applyKit(api, cfg());
	assert.deepEqual(res.map((r) => r.active), [true, false, true]);
	assert.match(res[1].activateError!, /credentials missing/);
	assert.deepEqual((await applyKit(api, cfg(), { activate: false })).map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
});

// ---------------------------------------------------------------- the node

function nodeCtx(params: Record<string, unknown>, n8n: ReturnType<typeof fakeN8n>, credentials: Record<string, { id: string; name: string }> = CREDS) {
	return {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name: string, _i: number, fallback?: unknown) => (name in params ? params[name] : fallback),
		getCredentials: async () => ({ baseUrl: 'https://n8n.example.org/api/v1', apiKey: 'k' }),
		getNode: () => ({ name: 'Setup', type: 'roleAlphaSetup', typeVersion: 1, position: [0, 0], parameters: {}, credentials }),
		helpers: { httpRequestWithAuthentication: async (_t: string, req: any) => (n8n.api as any).request(req.method, req.url.slice('https://n8n.example.org/api/v1'.length), req.body, req.qs) },
	} as any;
}

const base = { organisation: 'Example Org', endpointUrl: 'https://rolealpha.app/api/mcp', n8nUrl: 'https://n8n.example.org', mailFrom: 'n8n@example.org', language: 'en', modelProvider: 'anthropic', model: 'claude-opus-5-5', options: {} };

test('The Setup node previews, sets up, and asks for what is missing', async () => {
	const n8n = fakeN8n();
	const [preview] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'preview' }, n8n));
	assert.deepEqual(preview.map((o) => (o.json as any).action), ['create', 'create', 'create']);
	assert.equal(n8n.store.size, 0, 'a preview changes nothing');
	const [done] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp' }, n8n));
	assert.deepEqual(done.map((o) => [(o.json as any).action, (o.json as any).version]), [['create', PACKAGE_VERSION], ['create', PACKAGE_VERSION], ['create', PACKAGE_VERSION]]);
	const follow = n8n.store.get((done[2].json as any).workflowId)!;
	assert.equal(node(follow, 'Propose').parameters.proposeOptions.internalHosts, 'n8n.example.org');

	const { smtp: _smtp, ...noMail } = CREDS;
	await assert.rejects(new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp' }, n8n, noMail)), /Pick these credentials on this node first: smtp/);
	await assert.rejects(new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp', n8nUrl: 'n8n.example.org' }, n8n)), /public address/);
});
