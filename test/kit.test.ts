import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { applyKit, approvalUrl, ensureCredentials, isSubWorkflow, ensureTables, EVENT_HEADER, KIT_CREDENTIALS, eventUrl, findAgentTools, KIT_NAMES, KIT_PARTS, KIT_TABLES, KIT_TAG, kitHash, kitWorkflow, planKit, readKit, setUpKit, tablesOf, type KitConfig, type KitPart } from '../lib/kit';
import { PACKAGE_VERSION } from '../lib/version';
import { N8nApi, readBinding, type N8nWorkflow } from '../lib/workflows';
import { RoleAlphaSetup } from '../nodes/RoleAlphaSetup/RoleAlphaSetup.node';

const CREDS = {
	mcpOAuth2Api: { id: 'c-mcp', name: 'roleALPHA MCP' },
	n8nApi: { id: 'c-n8n', name: 'n8n API' },
	approvalSealApi: { id: 'c-seal', name: 'Approval Seal' },
	smtp: { id: 'c-smtp', name: 'SMTP' },
	anthropicApi: { id: 'c-ai', name: 'Anthropic' },
	httpHeaderAuth: { id: 'c-hook', name: 'Event header' },
};
const TABLES = Object.fromEntries(Object.keys(KIT_TABLES).map((name, i) => [name, `t-${i}`]));
const PART1: KitPart[] = ['chains', 'approve', 'follow'];

const cfg = (over: Partial<KitConfig> = {}): KitConfig => ({
	organisation: 'Example Org',
	endpointUrl: 'https://ra.example.org/api/mcp',
	n8nUrl: 'https://n8n.example.org/',
	mailFrom: 'n8n@example.org',
	governingStep: 'automation:workflow-changes',
	codeGoverningStep: 'automation:workflow-code-changes',
	language: 'de',
	timeZone: 'Europe/Vienna',
	credentials: CREDS,
	model: { provider: 'anthropic', name: 'claude-opus-5-5' },
	runnerWorkflow: '',
	internalHosts: ['n8n.example.org', 'crm-db'],
	routesTableId: null,
	tables: TABLES,
	chainSchedule: '30 5 * * *',
	version: '9.9.9',
	...over,
});

const node = (wf: N8nWorkflow, name: string) => wf.nodes.find((n) => n.name === name) as any;
const settings = (wf: N8nWorkflow) => Object.fromEntries(node(wf, 'Settings').parameters.assignments.assignments.map((a: any) => [a.name, a.value]));
const targets = (wf: N8nWorkflow, from: string) => (wf.connections[from]?.main ?? []).flat().map((c) => c.node);
const refsAll = Object.fromEntries(KIT_PARTS.map((p) => [KIT_NAMES[p], `id-${p}`]));

/** A fake n8n API with tags, activation, data tables and archived workflows. */
function fakeN8n(initial: N8nWorkflow[] = [], opts: { failActivation?: string[]; tables?: Array<{ id: string; name: string }>; credentials?: Array<{ id: string; name: string; type: string }>; noCredentialList?: boolean } = {}) {
	const store = new Map(initial.map((w) => [w.id!, structuredClone(w)]));
	const tables = new Map((opts.tables ?? []).map((t) => [t.id, { ...t, columns: [] as unknown[] }]));
	const tagIds = new Map<string, string>();
	const credentials = new Map<string, { id: string; name: string; type: string; data: Record<string, unknown> }>((opts.credentials ?? []).map((c) => [c.id, { ...c, data: {} }]));
	let next = 1;
	const api = new N8nApi(async (method, path, body, qs) => {
		const id = decodeURIComponent(path.split('/')[2] ?? '');
		if (method === 'GET' && path === '/credentials') {
			if (opts.noCredentialList) throw new Error('404 not found');
			return { data: [...credentials.values()].map(({ id: cid, name, type }) => ({ id: cid, name, type })), nextCursor: null };
		}
		if (method === 'POST' && path === '/credentials') {
			const b = body as { name: string; type: string; data: Record<string, unknown> };
			const c = { id: `cr${credentials.size + 1}`, ...b };
			credentials.set(c.id, c);
			return { id: c.id, name: c.name, type: c.type };
		}
		if (method === 'GET' && path === '/data-tables') return { data: [...tables.values()].map(({ id: tid, name }) => ({ id: tid, name })), nextCursor: null };
		if (method === 'POST' && path === '/data-tables') {
			const b = body as { name: string; columns: unknown[] };
			const t = { id: `dt${tables.size + 1}`, name: b.name, columns: b.columns };
			tables.set(t.id, t);
			return t;
		}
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
	return { api, store, tables, credentials };
}
const byPart = (store: Map<string, N8nWorkflow>, part: KitPart) => [...store.values()].find((w) => readKit(w)?.part === part)!;

// ---------------------------------------------------------------- templates

test('The package version is the one in package.json', () => {
	const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
	assert.equal(PACKAGE_VERSION, pkg.version);
});

test('No template names a tenant, a system or an installation', () => {
	for (const part of KIT_PARTS) {
		const text = JSON.stringify(kitWorkflow(part, cfg(), refsAll).workflow);
		assert.doesNotMatch(text, /3399e431|directus|postiz|odoo|zammad|mk_|rolealpha\.app|Domänenkatalog/i, part);
	}
});

test('Every template is filled in: settings, credentials, endpoint, tables, calls between kit workflows', () => {
	for (const part of KIT_PARTS) {
		const made = kitWorkflow(part, cfg(), refsAll);
		assert.deepEqual([made.missing, made.missingTables, made.missingWorkflows], [[], [], []], part);
		for (const n of made.workflow.nodes) {
			for (const c of Object.values((n.credentials ?? {}) as Record<string, { id: string }>)) assert.ok(c.id.startsWith('c-'), `${part}: ${n.name}`);
			const p = n.parameters as any;
			if (typeof p.endpointUrl === 'string' && !p.endpointUrl.startsWith('=')) assert.equal(p.endpointUrl, 'https://ra.example.org/api/mcp', `${part}: ${n.name}`);
			if (p.dataTableId?.cachedResultName) assert.ok(String(p.dataTableId.value).startsWith('t-'), `${part}: ${n.name}`);
		}
		const s = node(made.workflow, 'Settings');
		if (s) assert.equal(settings(made.workflow).organisation, 'Example Org', part);
	}
	const runner = kitWorkflow('runner', cfg(), refsAll).workflow;
	assert.equal(node(runner, 'rolealpha_read').parameters.workflowId.value, 'id-read');
	assert.equal(node(runner, 'remember').parameters.workflowId.value, 'id-remember');
	assert.equal(node(runner, 'Wake Agent').parameters.workflowId.value, '={{ $workflow.id }}', 'wake-ups start the same runner');
	assert.equal(node(kitWorkflow('scheduler', cfg(), refsAll).workflow, 'Run Agent').parameters.workflowId.value, 'id-runner');
	assert.equal(settings(kitWorkflow('scheduler', cfg(), refsAll).workflow).timeZone, 'Europe/Vienna');
	const router = kitWorkflow('router', cfg(), refsAll).workflow;
	assert.equal(node(router, 'Run Agent').parameters.workflowId.value, 'id-runner');
	assert.equal(node(router, 'Event').parameters.path, 'rolealpha-event');
	const follow = kitWorkflow('follow', cfg(), refsAll).workflow;
	assert.equal(settings(follow).approvalUrl, 'https://n8n.example.org/webhook/rolealpha-workflow-approval');
	assert.deepEqual(node(follow, 'Propose').parameters.proposeOptions, { runnerWorkflow: 'roleALPHA: Runner', internalHosts: 'n8n.example.org, crm-db' });
	assert.equal(node(follow, 'Check the chains').parameters.workflowId.value, 'id-chains');
	assert.equal(approvalUrl(cfg()), settings(follow).approvalUrl);
	assert.equal(eventUrl(cfg()), 'https://n8n.example.org/webhook/rolealpha-event');
	const chains = kitWorkflow('chains', cfg(), refsAll).workflow;
	assert.equal(node(chains, 'Every morning').parameters.rule.interval[0].expression, '30 5 * * *');
	assert.equal(node(chains, 'Routes').parameters.dataTableId.value, TABLES['roleALPHA Routes'], 'the kit\'s own route table');
});

test('What is missing is named: tables, kit workflows it calls, credentials', () => {
	const made = kitWorkflow('runner', cfg({ tables: {}, credentials: { mcpOAuth2Api: CREDS.mcpOAuth2Api } }), {});
	assert.deepEqual(made.missingTables.sort(), tablesOf('runner').sort());
	assert.deepEqual(made.missingWorkflows.sort(), ['roleALPHA: Draft', 'roleALPHA: Read', 'roleALPHA: Remember']);
	assert.deepEqual(made.missing, ['anthropicApi']);
	assert.deepEqual(tablesOf('runner').sort(), ['roleALPHA Knowledge', 'roleALPHA Last Runs', 'roleALPHA Memory', 'roleALPHA Routes', 'roleALPHA Settings', 'roleALPHA Share Cache', 'roleALPHA Waits']);
	assert.deepEqual(tablesOf('remember').sort(), ['roleALPHA Knowledge', 'roleALPHA Memory']);
	assert.deepEqual(tablesOf('usage'), ['roleALPHA Prices']);
	assert.deepEqual(tablesOf('chains'), [], 'chains brings its route table from outside');
});

test('Every read of a table goes on when the table is empty', () => {
	for (const part of KIT_PARTS) {
		for (const n of kitWorkflow(part, cfg(), refsAll).workflow.nodes) {
			if (n.type === 'n8n-nodes-base.dataTable' && (n.parameters as any).operation === 'get') assert.equal((n as any).alwaysOutputData, true, `${part}: ${n.name}`);
		}
	}
});

test('Decisions go by mail, or to the organisation\'s own workflow (e.g. chat cards)', () => {
	const mail = kitWorkflow('router', cfg(), refsAll).workflow;
	assert.ok(node(mail, 'Ask to Decide'));
	assert.deepEqual(targets(mail, 'Who Decides'), ['Deciding Roles']);
	const cards = kitWorkflow('router', cfg({ decisionWorkflow: { id: 'w-cards', name: 'Teams: Ask to Decide', description: '', inputs: ['stepCustomId', 'keys', 'deciders', 'thread'] } }), refsAll).workflow;
	for (const gone of ['Deciding Roles', 'Persons', 'Has an Address?', 'Ask to Decide']) assert.equal(node(cards, gone), undefined, gone);
	assert.deepEqual(targets(cards, 'Who Decides'), ['Hand Over Decision']);
	const hand = node(cards, 'Hand Over Decision').parameters;
	assert.equal(hand.workflowId.value, 'w-cards');
	assert.deepEqual(Object.keys(hand.workflowInputs.value), ['stepCustomId', 'keys', 'deciders', 'thread']);
	assert.equal(hand.workflowInputs.value.thread, '', 'an input the router does not know stays empty');
	assert.match(hand.workflowInputs.value.deciders, /persons/);
});

test('Without a route table the check knows no routes; without the chain workflow nothing calls it', () => {
	const none = kitWorkflow('chains', cfg({ tables: {} })).workflow;
	assert.equal(node(none, 'Routes'), undefined);
	assert.deepEqual(targets(none, 'Settings'), ['Check chains']);
	assert.equal(node(none, 'Check chains').parameters.routes, '={{ [] }}');
	const own = kitWorkflow('chains', cfg({ routesTableId: 'dt-own' })).workflow;
	assert.equal(node(own, 'Routes').parameters.dataTableId.value, 'dt-own', 'a route table named in Setup wins');
	const alone = kitWorkflow('follow', cfg()).workflow;
	assert.equal(node(alone, 'Check the chains'), undefined);
	assert.ok(!targets(alone, 'Detect changes').includes('Any changes?'));
	assert.equal(node(alone, 'Propose').parameters.proposeOptions.runnerWorkflow, undefined, 'no runner, no templates');
});

test('An OpenAI model replaces every Anthropic one, connections included', () => {
	const openai = cfg({ model: { provider: 'openai', name: 'gpt-x' }, credentials: { ...CREDS, openAiApi: { id: 'c-oa', name: 'OpenAI' } } });
	const runner = kitWorkflow('runner', openai, refsAll);
	assert.deepEqual(runner.missing, []);
	assert.equal(node(runner.workflow, 'Claude'), undefined);
	assert.deepEqual([node(runner.workflow, 'Model').type, node(runner.workflow, 'Model Share').parameters.model.value], ['@n8n/n8n-nodes-langchain.lmChatOpenAi', 'gpt-x']);
	assert.deepEqual(runner.workflow.connections['Model Share'], { ai_languageModel: [[{ node: 'Role Share', type: 'ai_languageModel', index: 0 }]] });
	assert.deepEqual(kitWorkflow('follow', cfg({ model: { provider: 'openai', name: 'gpt-x' } }), refsAll).missing, ['openAiApi']);
});

test('Agent tools of the organisation are found by name or ID and attached to the agent', () => {
	const tool: N8nWorkflow = { id: 'w-crm', name: 'Agent: CRM Access', active: true, nodes: [{ name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: { workflowInputs: { values: [{ name: 'agentUuid' }, { name: 'runId' }, { name: 'action' }, { name: 'query' }] } } }], connections: {} };
	(tool as any).description = 'Reads and writes CRM records the agent\'s roles may use.';
	const found = findAgentTools([tool], ['Agent: CRM Access', 'w-crm', 'nope']);
	assert.deepEqual(found.notFound, ['nope']);
	const runner = kitWorkflow('runner', cfg({ agentTools: found.tools }), refsAll).workflow;
	const a = node(runner, 'crm_access');
	const b = node(runner, 'crm_access_2');
	assert.equal(a.parameters.description, 'Reads and writes CRM records the agent\'s roles may use.');
	assert.deepEqual(a.parameters.workflowInputs.value, { agentUuid: "={{ $('Prepare').first().json.agentUuid }}", runId: '={{ $execution.id }}', action: "={{ $fromAI('action', '', 'string') }}", query: "={{ $fromAI('query', '', 'string') }}" });
	assert.ok(b, 'the same workflow twice gets two names');
	assert.deepEqual(runner.connections.crm_access, { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] });
});

// ---------------------------------------------------------------- setting it up

test('Setup makes the seal key and the event router\'s header itself, once, and finds them again', async () => {
	const { api, credentials } = fakeN8n();
	const { httpHeaderAuth: _h, approvalSealApi: _a, ...plain } = CREDS;
	const first = await ensureCredentials(api, plain, { create: true });
	assert.deepEqual(first.steps.map((s) => [s.type, s.action, s.name]), [['approvalSealApi', 'create', 'roleALPHA Approval Seal'], ['httpHeaderAuth', 'create', 'roleALPHA Event Router']]);
	const seal = [...credentials.values()].find((c) => c.type === 'approvalSealApi')!;
	assert.ok(String(seal.data.key).length >= 32, 'a key long enough for the seal');
	assert.equal(first.steps[0].header, undefined, 'the seal key is never shown');
	const hook = first.steps[1].header!;
	assert.equal(hook.name, EVENT_HEADER);
	assert.equal(hook.value, [...credentials.values()].find((c) => c.type === 'httpHeaderAuth')!.data.value);
	const again = await ensureCredentials(api, plain, { create: true });
	assert.deepEqual(again.steps.map((s) => [s.action, s.header]), [['exists', undefined], ['exists', undefined]], 'found again, the value is not shown twice');
	assert.equal(credentials.size, 2);
	const picked = await ensureCredentials(api, CREDS, { create: true, parts: ['router'] });
	assert.deepEqual(picked.steps.map((s) => [s.type, s.action, s.credentialId]), [['httpHeaderAuth', 'picked', 'c-hook']], 'a picked one wins; only what the parts need');
	assert.deepEqual((await ensureCredentials(api, plain, { create: true, parts: ['chains'] })).steps, []);
	const blind = await ensureCredentials(fakeN8n([], { noCredentialList: true }).api, plain, { create: true, parts: ['approve'] });
	assert.deepEqual(blind.steps.map((s) => s.action), ['missing'], 'without a list nothing is made blindly');
	assert.deepEqual(Object.keys(KIT_CREDENTIALS), ['approvalSealApi', 'httpHeaderAuth']);
});

test('Set Up creates the tables, then every workflow in order, wires and activates them; again changes nothing', async () => {
	const { api, store, tables } = fakeN8n([], { tables: [{ id: 'old', name: 'roleALPHA Settings' }] });
	const res = await setUpKit(api, cfg({ tables: undefined }));
	const tableSteps = res.filter((r) => r.part === 'table') as any[];
	assert.deepEqual(tableSteps.map((t) => [t.name, t.action]).sort(), Object.keys(KIT_TABLES).map((n) => [n, n === 'roleALPHA Settings' ? 'exists' : 'create']).sort());
	assert.equal(tables.size, Object.keys(KIT_TABLES).length);
	const waits = [...tables.values()].find((t) => t.name === 'roleALPHA Waits') as any;
	assert.deepEqual(waits.columns, KIT_TABLES['roleALPHA Waits'], 'created with its columns');
	const flows = res.filter((r) => r.part !== 'table' && r.part !== 'credential') as any[];
	assert.deepEqual(flows.map((r) => [r.part, r.action, r.active]), KIT_PARTS.map((p) => [p, 'create', true]));
	for (const r of flows) assert.deepEqual([r.missingCredentials, r.missingTables, r.missingWorkflows], [[], undefined, undefined], r.part);
	const runner = byPart(store, 'runner');
	assert.equal(node(runner, 'rolealpha_draft').parameters.workflowId.value, byPart(store, 'draft').id);
	assert.equal(node(runner, 'Get Waits').parameters.dataTableId.value, tableSteps.find((t) => t.name === 'roleALPHA Waits').tableId);
	assert.equal(node(runner, 'Get Settings').parameters.dataTableId.value, 'old', 'an existing table is used as it is');
	assert.equal(node(byPart(store, 'router'), 'Run Agent').parameters.workflowId.value, runner.id);
	assert.equal(node(byPart(store, 'follow'), 'Check the chains').parameters.workflowId.value, byPart(store, 'chains').id);
	assert.deepEqual(flows.find((r) => r.part === 'router').urls, ['https://n8n.example.org/webhook/rolealpha-event']);
	for (const p of KIT_PARTS) {
		const wf = byPart(store, p);
		assert.deepEqual([wf.tags?.map((t) => t.name), readKit(wf)?.hash], [[KIT_TAG], kitHash(wf)], p);
		assert.equal(readBinding(wf), null, 'a kit workflow is not managed by the builder');
	}

	const again = await setUpKit(api, cfg({ tables: undefined }));
	assert.deepEqual(again.filter((r) => r.part !== 'table' && r.part !== 'credential').map((r) => r.action), KIT_PARTS.map(() => 'unchanged'));
	assert.equal(store.size, KIT_PARTS.length);
	assert.ok(again.filter((r) => r.part === 'table').every((r) => r.action === 'exists'));
});

test('A preview creates nothing and names the tables it would create', async () => {
	const { api, store, tables } = fakeN8n();
	const res = await setUpKit(api, cfg({ tables: undefined }), { preview: true, parts: ['runner'] });
	assert.deepEqual(res.filter((r) => r.part !== 'credential').map((r) => [r.part, r.action]), [...tablesOf('runner').map(() => ['table', 'create']), ['runner', 'create']]);
	assert.equal((res.at(-1) as any).missingTables, undefined, 'tables about to be created are not missing');
	assert.deepEqual((res.at(-1) as any).missingWorkflows.sort(), ['roleALPHA: Draft', 'roleALPHA: Read', 'roleALPHA: Remember'], 'tools not set up are named');
	assert.deepEqual([store.size, tables.size], [0, 0]);
	assert.deepEqual((await ensureTables(api, { parts: ['chains'] })).steps, []);
});

test('A tool made anew changes the runner that calls it', async () => {
	const { api, store } = fakeN8n();
	await setUpKit(api, cfg({ tables: undefined }), { parts: ['read', 'draft', 'remember', 'runner'] });
	const readId = byPart(store, 'read').id!;
	store.delete(readId);
	const res = await setUpKit(api, cfg({ tables: undefined }), { parts: ['read', 'draft', 'remember', 'runner'] });
	assert.deepEqual(res.filter((r) => r.part !== 'table' && r.part !== 'credential').map((r) => [r.part, r.action]), [['read', 'create'], ['draft', 'unchanged'], ['remember', 'unchanged'], ['runner', 'update']]);
	assert.equal(node(byPart(store, 'runner'), 'rolealpha_read').parameters.workflowId.value, byPart(store, 'read').id);
});

test('A new package version updates in place and keeps node and webhook IDs', async () => {
	const { api, store } = fakeN8n();
	const first = await applyKit(api, cfg(), { parts: PART1 });
	const approveId = first[1].workflowId!;
	const before = store.get(approveId)!.nodes.find((n) => n.name === 'Approval link')!;
	const res = await applyKit(api, cfg({ version: '10.0.0' }), { parts: PART1 });
	assert.deepEqual(res.map((r) => r.action), ['update', 'update', 'update']);
	assert.equal(store.size, 3);
	const after = store.get(approveId)!.nodes.find((n) => n.name === 'Approval link')!;
	assert.deepEqual([after.id, after.webhookId], [before.id, before.webhookId]);
	assert.equal(readKit(store.get(approveId)!)?.version, '10.0.0');
});

test('A workflow changed by hand is kept, or replaced with a backup when asked', async () => {
	const { api, store } = fakeN8n();
	const first = await applyKit(api, cfg(), { parts: PART1 });
	const followId = first[2].workflowId!;
	store.get(followId)!.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts = 3;
	const kept = await applyKit(api, cfg({ version: '10.0.0' }), { parts: PART1 });
	assert.equal(kept[2].action, 'keep_changed');
	assert.equal(store.get(followId)!.nodes.find((n) => n.name === 'Propose')!.parameters.maxAttempts, 3);

	const replaced = await applyKit(api, cfg({ version: '10.0.0' }), { overwriteChanged: true, parts: PART1 });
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
	const plan = planKit([...store.values()], cfg(), { parts: PART1 });
	assert.deepEqual(plan.map((s) => s.action), ['create', 'conflict', 'create']);
	assert.match(plan[1].reason, /same name/);
	const res = await applyKit(api, cfg(), { parts: PART1 });
	assert.equal(res[1].action, 'conflict');
	assert.equal(readKit(store.get('old1')!), null, 'nothing taken over');

	const adopted = await applyKit(api, cfg(), { adoptExisting: true, parts: PART1 });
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

test('Sub-workflows are always active; Activate is about workflows that start by themselves', async () => {
	const { api, store } = fakeN8n();
	const res = await applyKit(api, cfg(), { activate: false, parts: ['read', 'draft', 'remember', 'runner', 'scheduler'] });
	assert.deepEqual(res.map((r) => [r.part, r.active]), [['read', true], ['draft', true], ['remember', true], ['runner', true], ['scheduler', false]]);
	assert.equal(byPart(store, 'scheduler').active, false, 'a schedule waits for Activate');
	assert.deepEqual(KIT_PARTS.filter((p) => isSubWorkflow(kitWorkflow(p, cfg(), refsAll).workflow)), ['read', 'draft', 'remember', 'runner']);
});

test('An activation n8n refuses is reported, the rest goes on', async () => {
	const { api } = fakeN8n([], { failActivation: ['w2'] });
	const res = await applyKit(api, cfg(), { parts: PART1 });
	assert.deepEqual(res.map((r) => r.active), [true, false, true]);
	assert.match(res[1].activateError!, /credentials missing/);
	assert.deepEqual((await applyKit(api, cfg(), { activate: false, parts: PART1 })).map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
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

const base = { organisation: 'Example Org', endpointUrl: 'https://ra.example.org/api/mcp', n8nUrl: 'https://n8n.example.org', mailFrom: 'n8n@example.org', language: 'en', modelProvider: 'anthropic', model: 'claude-opus-5-5', options: {} };

test('The Setup node previews, sets up, attaches agent tools, and asks for what is missing', async () => {
	const tool: N8nWorkflow = { id: 'w-crm', name: 'CRM Access', active: true, nodes: [{ name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: { workflowInputs: { values: [{ name: 'agentUuid' }, { name: 'query' }] } } }], connections: {} };
	const n8n = fakeN8n([tool]);
	const [preview] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'preview' }, n8n));
	assert.deepEqual(preview.filter((o) => !['table', 'credential'].includes((o.json as any).part)).map((o) => (o.json as any).action), KIT_PARTS.map(() => 'create'));
	assert.equal(n8n.store.size, 1, 'a preview changes nothing');
	const [done] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp', options: { agentTools: 'CRM Access', parts: ['read', 'draft', 'remember', 'runner', 'follow'] } }, n8n));
	assert.deepEqual(done.filter((o) => !['table', 'credential'].includes((o.json as any).part)).map((o) => [(o.json as any).part, (o.json as any).action, (o.json as any).version]), ['read', 'draft', 'remember', 'runner', 'follow'].map((p) => [p, 'create', PACKAGE_VERSION]));
	const runner = byPart(n8n.store, 'runner');
	assert.equal(node(runner, 'crm_access').parameters.workflowId.value, 'w-crm');
	assert.equal(node(byPart(n8n.store, 'follow'), 'Propose').parameters.proposeOptions.internalHosts, 'n8n.example.org');

	const { smtp: _smtp, ...noMail } = CREDS;
	await assert.rejects(new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp' }, n8n, noMail)), /Pick these credentials on this node first: smtp/);
	await assert.rejects(new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp', n8nUrl: 'n8n.example.org' }, n8n)), /public address/);
	await assert.rejects(new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp', options: { agentTools: 'Nope' } }, n8n)), /Agent Tools: no workflow named or with the ID Nope/);
	const { httpHeaderAuth: _h, approvalSealApi: _a, ...plain } = CREDS;
	const [withoutHook] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'preview', options: { parts: ['router', 'approve'] } }, n8n, plain));
	const j = withoutHook.map((o) => o.json as any);
	assert.deepEqual(j.filter((x) => x.part === 'credential').map((x) => [x.type, x.action]), [['approvalSealApi', 'create'], ['httpHeaderAuth', 'create']], 'a preview names what Setup would make');
	assert.deepEqual(j.filter((x) => x.part === 'router' || x.part === 'approve').map((x) => x.missingCredentials), [[], []], 'what Setup makes is not missing');
	const [made] = await new RoleAlphaSetup().execute.call(nodeCtx({ ...base, operation: 'setUp', options: { parts: ['router', 'approve'] } }, n8n, plain));
	const router = byPart(n8n.store, 'router');
	assert.equal(node(router, 'Event').credentials.httpHeaderAuth.name, 'roleALPHA Event Router');
	assert.equal((made.find((o) => (o.json as any).type === 'httpHeaderAuth')!.json as any).header.name, EVENT_HEADER);
});
