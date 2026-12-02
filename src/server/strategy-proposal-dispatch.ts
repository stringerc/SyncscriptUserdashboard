/**
 * Shared approve/dismiss path for strategy proposals — extracted from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3). Used by the proposals
 * POST endpoint, Discord buttons, the Foundry inbox, and the extracted
 * agents routes module. Approval dispatches the underlying action
 * (budget raise, devin_task, or agent task); a bare status flip without
 * dispatch would lie.
 */
import { listStrategyProposals, decideStrategyProposal } from '../lib/cortex-agents/strategy-proposals';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';

export async function decideStrategyProposalWithDispatch(id: string, decision: 'approved' | 'dismissed', edit?: { text?: string; to?: string }): Promise<{ ok: boolean; note?: string }> {
  const agentRuntime = getAgentRuntime();
        const p = listStrategyProposals().find((x) => x.id === id);
        if (!p || p.status !== 'pending') return { ok: false, note: 'already decided or unknown' };
        // Editable draft approval (OpenSuperBot pattern): the human can
        // adjust the message text/recipient inline before dispatch —
        // approve-with-edit, not just approve. Persisted via the proposal
        // record so the audit trail shows what was actually sent.
        if (decision === 'approved' && edit && p.taskInput?.messageSend) {
          const ms = p.taskInput.messageSend as any;
          if (edit.text != null) ms.text = String(edit.text).slice(0, 600);
          if (edit.to != null) ms.to = String(edit.to).slice(0, 120);
        }
        if (decision === 'dismissed') {
          decideStrategyProposal(id, 'dismissed');
          return { ok: true, note: 'dismissed' };
        }
        if (p.action?.type === 'budgetRaise' || p.action?.type === 'budgetTrim') {
          const okBudget = agentRuntime.setDailyBudget(p.action.agentId as any, p.action.budget);
          const verb = p.action.type === 'budgetTrim' ? 'trimmed' : 'raised';
          decideStrategyProposal(id, okBudget ? 'executed' : 'approved', okBudget ? `budget ${p.action.agentId} → ${p.action.budget}/day` : `budget ${p.action.type} failed`);
          return { ok: okBudget, note: okBudget ? `budget ${verb}: ${p.action.agentId} → ${p.action.budget}/day` : `${p.action.type} failed` };
        }
        if (p.kind === 'devin_task') {
          // Flip approved BEFORE dispatch — the worker verifies status.
          decideStrategyProposal(id, 'approved', 'pre-dispatch approval');
          const t = agentRuntime.submitTask('devin' as any, 'devin_task', String(p.title || '').slice(0, 120), {
            instruction: p.instruction, ...(p.taskInput || {}), approvedProposalId: p.id,
          });
          if (!t.ok) {
            decideStrategyProposal(id, 'failed', String(t.error || 'dispatch rejected'));
            return { ok: false, note: String(t.error || 'dispatch rejected') };
          }
          const taskId = t.task?.id || 'unknown';
          decideStrategyProposal(id, 'approved', `dispatched ${taskId}`, taskId);
          return { ok: true, note: `devin session launching (${taskId})` };
        }
        const t = agentRuntime.submitTask(p.agentId as any, p.kind, String(p.title || '').slice(0, 120), {
          instruction: p.instruction, ...(p.taskInput || {}),
        });
        if (!t.ok) {
          decideStrategyProposal(id, 'failed', String(t.error || 'dispatch rejected'));
          return { ok: false, note: String(t.error || 'dispatch rejected') };
        }
        const taskId = t.task?.id || 'unknown';
        decideStrategyProposal(id, 'approved', `dispatched ${taskId}`, taskId);
        return { ok: true, note: `dispatched to ${p.agentId} (${taskId})` };
}
