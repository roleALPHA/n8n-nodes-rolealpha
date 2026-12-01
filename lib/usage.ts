/**
 * What a run of the runner consumed, read from its finished execution.
 *
 * n8n keeps the token count of every model call in the run data of the model node
 * (`tokenUsage: { promptTokens, completionTokens }`). A workflow cannot read that while it runs,
 * so the usage is collected afterwards: every finished execution of the runner once, in order,
 * behind a cursor. A run counts only if roleALPHA gave it a run token (Start Run); its run ID and
 * agent come from there. The totals go to roleALPHA with Report Usage, for the agent's budget.
 */

import type { N8nApi, N8nWorkflow } from './workflows';

export interface RunUsage {
	executionId: string;
	runId: string;
	agentUuid: string;
	/** The model with the most tokens in this run; prices are looked up for it. */
	model: string;
	inputTokens: number;
	outputTokens: number;
	/** Model calls counted. */
	calls: number;
	status: string;
	finishedAt: string | null;
}

const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});

/** The model of every chat model node of a workflow, by node name. */
export function modelsOf(wf: Pick<N8nWorkflow, 'nodes'> | null | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const n of wf?.nodes ?? []) {
		if (!/lmChat/i.test(n.type)) continue;
		const m = obj(n.parameters).model;
		const id = typeof m === 'string' ? m : String(obj(m).value ?? '');
		if (id && !id.startsWith('=')) out[n.name] = id;
	}
	return out;
}

/** The usage of one finished execution of the runner; null when it ran no model or had no run token. */
export function usageOfExecution(execution: unknown, models: Record<string, string> = {}): RunUsage | null {
	const e = obj(execution);
	const run = obj(obj(obj(e.data).resultData).runData);
	const start = obj(obj(run['Start Run']?.[0]).data).main?.[0]?.[0]?.json;
	if (!start || start.started !== true || !start.agentUuid) return null;
	let inputTokens = 0;
	let outputTokens = 0;
	let calls = 0;
	const perModel = new Map<string, number>();
	for (const [name, runs] of Object.entries(run)) {
		for (const r of Array.isArray(runs) ? runs : []) {
			const j = obj(obj(r).data).ai_languageModel?.[0]?.[0]?.json;
			const u = obj(obj(j).tokenUsage ?? obj(j).tokenUsageEstimate);
			if (u.promptTokens === undefined && u.completionTokens === undefined) continue;
			const i = Math.max(0, Number(u.promptTokens) || 0);
			const o = Math.max(0, Number(u.completionTokens) || 0);
			inputTokens += i;
			outputTokens += o;
			calls++;
			const m = models[name] ?? '';
			perModel.set(m, (perModel.get(m) ?? 0) + i + o);
		}
	}
	if (calls === 0) return null;
	const model = [...perModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
	return {
		executionId: String(e.id ?? ''),
		runId: String(start.runId ?? e.id ?? ''),
		agentUuid: String(start.agentUuid).toLowerCase(),
		model,
		inputTokens,
		outputTokens,
		calls,
		status: String(e.status ?? ''),
		finishedAt: typeof e.stoppedAt === 'string' ? e.stoppedAt : null,
	};
}

const FINISHED = /^(success|error|crashed|canceled|cancelled)$/i;
const num = (id: unknown) => Number(String(id ?? '').replace(/\D/g, '')) || 0;

export interface CollectResult {
	usage: RunUsage[];
	/** The last execution counted; the next run goes on from there. */
	cursor: string;
	/** Executions looked at, and whether a run still going held the cursor back. */
	seen: number;
	waiting: boolean;
	started: boolean;
}

/**
 * The usage of the runner's executions after the cursor, oldest first, up to the first that is
 * still running (it is counted next time). Without a cursor it starts now and counts nothing from
 * before, like Detect Changes.
 */
export async function collectRunUsage(api: N8nApi, runner: N8nWorkflow, cursor: string | undefined, opts: { max?: number } = {}): Promise<CollectResult> {
	const max = Math.min(Math.max(opts.max ?? 100, 1), 500);
	const recent = await api.listExecutions({ workflowId: String(runner.id ?? ''), includeData: !!cursor, limit: cursor ? max : 1 });
	if (!cursor) {
		const newest = recent.map((x) => num(x.id)).sort((a, b) => b - a)[0] ?? 0;
		return { usage: [], cursor: String(newest), seen: 0, waiting: false, started: true };
	}
	const after = recent.filter((x) => num(x.id) > num(cursor)).sort((a, b) => num(a.id) - num(b.id));
	const models = modelsOf(runner);
	const usage: RunUsage[] = [];
	let next = cursor;
	let waiting = false;
	for (const x of after) {
		if (!FINISHED.test(String(x.status ?? ''))) {
			waiting = true;
			break;
		}
		const u = usageOfExecution(x, models);
		if (u) usage.push(u);
		next = String(x.id);
	}
	return { usage, cursor: next, seen: after.length, waiting, started: false };
}
