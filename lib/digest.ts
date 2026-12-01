/**
 * One mail per run instead of one per change. It lists what was applied without asking, each
 * with its undo link, and what waits for approval, each with its approve and reject links.
 * Every link is a signed one-time token for this one person; whether they may decide is
 * checked when they confirm.
 */

import { issueToken } from './approvalToken';

export interface DigestEntry {
	draftId?: string;
	draftName?: string;
	action?: string;
	entityName?: string;
	change?: string;
	reason?: string;
	notes?: string[];
	contentHash?: string;
	reviewHtml?: string;
	risk?: string | null;
	autoReason?: string;
	applied?: boolean;
	workflowId?: string;
	undoId?: string;
	appliedHash?: string;
	/** Why an allowed change was not applied after all; it then waits for approval. */
	applyError?: string;
	/** Applied, but n8n did not activate the new workflow. */
	activateError?: string;
}

export interface Digest {
	approver: string;
	subject: string;
	html: string;
	applied: number;
	waiting: number;
	expiresAt: string | null;
}

const escapeHtml = (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const link = (base: string, token: string, label: string) => `<a href="${escapeHtml(base)}?token=${token}">${label}</a>`;

export function buildDigest(
	entries: DigestEntry[],
	opts: { approver: string; approvalUrl: string; sealKey: string; validHours?: number; n8nUrl?: string; now?: Date },
): Digest {
	const base = opts.approvalUrl.trim();
	if (!/^https?:\/\//i.test(base)) throw new Error('Approval URL must start with http:// or https://');
	const issue = (draftId: string, contentHash: string, decision: 'approve' | 'reject' | 'undo') =>
		issueToken(opts.sealKey, { draftId, contentHash, approver: opts.approver, decision }, { validHours: opts.validHours, now: opts.now });
	const n8n = (opts.n8nUrl ?? '').trim().replace(/\/+$/, '');
	const look = (id: string | undefined, label: string) => (n8n && id ? ` · <a href="${escapeHtml(n8n)}/workflow/${encodeURIComponent(id)}">${label}</a>` : '');
	const head = (e: DigestEntry) => `<b>${escapeHtml(e.entityName || e.draftName || 'Change')}</b> (${escapeHtml(e.change ?? '')}): ${escapeHtml(e.action ?? '')}`;

	let expiresAt: string | null = null;
	const done: string[] = [];
	const open: string[] = [];
	for (const e of entries) {
		if (e.applied) {
			// A deactivation of a workflow that was not active leaves nothing to undo.
			const undo = e.undoId && e.appliedHash ? issue(e.undoId, e.appliedHash, 'undo') : null;
			if (undo) expiresAt ??= undo.expiresAt;
			const warn = e.activateError ? `<br><small>${escapeHtml(e.activateError)}</small>` : '';
			done.push(`<li>${head(e)}<br>${escapeHtml(e.reason)}<br><small>${escapeHtml(e.autoReason)}</small>${warn}<br>${undo ? link(base, undo.token, 'Undo') : 'Nothing to undo'}${look(e.workflowId, 'Look at it')}</li>`);
			continue;
		}
		if (!e.draftId || !e.contentHash) continue;
		const approve = issue(e.draftId, e.contentHash, 'approve');
		const reject = issue(e.draftId, e.contentHash, 'reject');
		expiresAt ??= approve.expiresAt;
		const why = e.applyError ? `<br><small>Not applied by itself: ${escapeHtml(e.applyError)}</small>` : e.autoReason ? `<br><small>${escapeHtml(e.autoReason)}</small>` : '';
		const notes = (e.notes ?? []).length > 0 ? `<br>Before approving: ${escapeHtml((e.notes ?? []).join('; '))}` : '';
		// reviewHtml is escaped where it is made (reviewHtml in workflows.ts).
		open.push(`<li>${head(e)}<br>${escapeHtml(e.reason)}${why}${notes}${e.reviewHtml ?? ''}${link(base, approve.token, 'Approve')} · ${link(base, reject.token, 'Reject')}${look(e.draftId, 'Look at the draft')}</li>`);
	}
	const parts: string[] = [];
	if (done.length > 0) parts.push(`<h3>Applied without asking (${done.length})</h3><p>roleALPHA allows these by the autonomy level of their value stream. Undo puts back what was there before, as long as nobody changed the workflow since.</p><ul>${done.join('')}</ul>`);
	if (open.length > 0) parts.push(`<h3>Waiting for your approval (${open.length})</h3><ul>${open.join('')}</ul>`);
	if (expiresAt) parts.push(`<p>The links are for you alone and work once, until ${escapeHtml(expiresAt.slice(0, 16).replace('T', ' '))} UTC.</p>`);
	const subject =
		done.length > 0 && open.length > 0
			? `Workflows: ${done.length} applied, ${open.length} to approve`
			: done.length > 0
				? `Workflows: ${done.length} applied without asking`
				: `Workflows: ${open.length} to approve`;
	return { approver: opts.approver, subject, html: parts.join(''), applied: done.length, waiting: open.length, expiresAt };
}
