import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'initiative-ledger-test-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

const ledger = await import('../cortex-initiative-ledger');

function prop(over: Record<string, unknown> = {}) {
  return {
    id: `p-${Math.random().toString(36).slice(2, 8)}`,
    title: 'Test proposal',
    summary: 'desc',
    category: 'system_resonance',
    urgency: 'medium',
    epistemicConfidence: 0.7,
    createdAt: Date.now(),
    requiresApproval: false,
    suggestedTool: 'cortex_goals',
    suggestedArgs: {},
    status: 'pending',
    ...over,
  };
}

beforeEach(() => {
  fs.writeFileSync(path.join(tmp, 'initiative-ledger.json'), JSON.stringify({ version: 1, proposals: [] }));
});

describe('initiative ledger', () => {
  it('upserts synced proposals and reads them back', () => {
    const p = prop({ id: 'sync-1' });
    const out = ledger.syncProposals([p]);
    expect(out.upserted).toBe(1);
    const all = ledger.listProposals();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('sync-1');
    expect(all[0].suggestedTool).toBe('cortex_goals');
    // persistence readback
    const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'initiative-ledger.json'), 'utf8'));
    expect(raw.proposals).toHaveLength(1);
  });

  it('server-side approved status survives a client pending re-sync', () => {
    ledger.syncProposals([prop({ id: 'keep-1' })]);
    ledger.approveProposal('keep-1', 'agent:prep');
    ledger.syncProposals([prop({ id: 'keep-1', status: 'pending' })]);
    const p = ledger.getProposal('keep-1');
    expect(p?.status).toBe('approved');
    expect(p?.approvedBy).toBe('agent:prep');
  });

  it('client-reported executed/failed/dismissed statuses are adopted', () => {
    ledger.syncProposals([prop({ id: 'done-1', status: 'executed', executionResult: { ok: true, summary: 'ok', atMs: 1 } })]);
    const p = ledger.getProposal('done-1');
    expect(p?.status).toBe('executed');
    expect(p?.executionResult?.ok).toBe(true);
  });

  it('dedupes pending proposals by dedupeKey, keeps terminal ones', () => {
    ledger.syncProposals([
      prop({ id: 'a', dedupeKey: 'k1' }),
      prop({ id: 'b', dedupeKey: 'k1' }),
    ]);
    const pending = ledger.pendingDecisions();
    expect(pending).toHaveLength(1);
  });

  it('approveProposal only moves pending → approved', () => {
    ledger.syncProposals([prop({ id: 'ap-1' })]);
    expect(ledger.approveProposal('ap-1', 'crew')?.status).toBe('approved');
    expect(ledger.approveProposal('ap-1', 'crew')).toBeNull(); // no longer pending
    expect(ledger.approvedAwaitingPickup().map((p) => p.id)).toContain('ap-1');
  });

  it('reportExecuted flips approved → executed/failed with summary', () => {
    ledger.syncProposals([prop({ id: 'ex-1' })]);
    ledger.approveProposal('ex-1', 'crew');
    ledger.reportExecuted('ex-1', false, 'tool error');
    const p = ledger.getProposal('ex-1');
    expect(p?.status).toBe('failed');
    expect(p?.executionResult?.summary).toBe('tool error');
  });

  it('drainSafePending approves only safe tier-1 whitelisted tools', () => {
    ledger.syncProposals([
      prop({ id: 'safe-1', suggestedTool: 'cortex_goals', autonomyTier: 1 }),
      prop({ id: 'unsafe-1', suggestedTool: 'run_command', autonomyTier: 1 }),
      prop({ id: 'tier2-1', suggestedTool: 'cortex_goals', autonomyTier: 2, requiresApproval: true }),
    ]);
    const out = ledger.drainSafePending('agent:prep');
    expect(out.approved.map((p) => p.id)).toEqual(['safe-1']);
    expect(out.skipped).toBe(2);
    expect(ledger.getProposal('unsafe-1')?.status).toBe('pending');
    expect(ledger.getProposal('tier2-1')?.status).toBe('pending');
  });

  it('client-accepted proposals mirror as approved (awaiting pickup, not pending)', () => {
    ledger.syncProposals([prop({ id: 'acc-1', status: 'accepted' })]);
    const p = ledger.getProposal('acc-1');
    expect(p?.status).toBe('approved');
    // No acceptedVia on legacy syncs → provenance is honestly unknown,
    // never silently labeled auto OR manual.
    expect(p?.approvedBy).toBe('client:unknown');
    // and it is not re-approvable
    expect(ledger.approveProposal('acc-1', 'agent:prep')).toBeNull();
  });

  it('acceptedVia distinguishes manual approval from trust-ladder auto-execution', () => {
    ledger.syncProposals([
      prop({ id: 'man-1', status: 'accepted', acceptedVia: 'manual' }),
      prop({ id: 'auto-1', status: 'accepted', acceptedVia: 'auto' }),
    ]);
    expect(ledger.getProposal('man-1')?.approvedBy).toBe('client:manual');
    expect(ledger.getProposal('man-1')?.acceptedVia).toBe('manual');
    expect(ledger.getProposal('auto-1')?.approvedBy).toBe('client:auto');
    expect(ledger.getProposal('auto-1')?.acceptedVia).toBe('auto');
  });

  it('explicit client accept supersedes earlier agent approver provenance', () => {
    // Reviewer catch: existing.approvedBy || via kept 'agent:warden' even
    // when the client later manually accepted — latest decision must win.
    fs.writeFileSync(path.join(tmp, 'initiative-ledger.json'), JSON.stringify({
      version: 1,
      proposals: [{
        id: 'legacy-1', title: 'T', summary: 'd', category: 'system_resonance',
        urgency: 'medium', epistemicConfidence: 0.7, createdAt: 1, updatedAtMs: 1,
        requiresApproval: true, suggestedTool: 'cortex_goals', suggestedArgs: {},
        status: 'snoozed', approvedBy: 'agent:warden', approvedAtMs: 1,
      }],
    }));
    ledger.syncProposals([prop({ id: 'legacy-1', status: 'accepted', acceptedVia: 'manual' })]);
    const p = ledger.getProposal('legacy-1');
    expect(p?.status).toBe('approved');
    expect(p?.approvedBy).toBe('client:manual');
    expect(p?.acceptedVia).toBe('manual');
  });

  it('accepted re-sync without acceptedVia preserves existing provenance', () => {
    fs.writeFileSync(path.join(tmp, 'initiative-ledger.json'), JSON.stringify({
      version: 1,
      proposals: [{
        id: 'legacy-2', title: 'T', summary: 'd', category: 'system_resonance',
        urgency: 'medium', epistemicConfidence: 0.7, createdAt: 1, updatedAtMs: 1,
        requiresApproval: true, suggestedTool: 'cortex_goals', suggestedArgs: {},
        status: 'snoozed', approvedBy: 'client:auto', acceptedVia: 'auto', approvedAtMs: 1,
      }],
    }));
    ledger.syncProposals([prop({ id: 'legacy-2', status: 'accepted' })]);
    const p = ledger.getProposal('legacy-2');
    expect(p?.approvedBy).toBe('client:auto');
    expect(p?.acceptedVia).toBe('auto');
  });

  it('isSafeAutoProposal rejects tier-2 and non-whitelisted tools', () => {
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'cortex_metacognition' })).toBe(true);
    // cortex_search/cortex_govtech were phantom tool names — pruned from
    // SAFE_AUTO_TOOLS because they exist nowhere in the dispatch layer.
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'cortex_search' })).toBe(false);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'read_file' })).toBe(true);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'cortex_govtech' })).toBe(false);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 2, requiresApproval: false, suggestedTool: 'cortex_goals' })).toBe(false);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: true, suggestedTool: 'cortex_goals' })).toBe(false);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'gmail_send' })).toBe(false);
    expect(ledger.isSafeAutoProposal({ autonomyTier: 1, requiresApproval: false, suggestedTool: 'run_command' })).toBe(false);
  });

  it('blocks new pending proposal when same dedupeKey was recently executed or approved', () => {
    ledger.syncProposals([prop({ id: 'ex-dup-1', dedupeKey: 'free_energy' })]);
    ledger.approveProposal('ex-dup-1', 'crew');
    ledger.reportExecuted('ex-dup-1', true, 'done');

    const res = ledger.syncProposals([prop({ id: 'ex-dup-2', dedupeKey: 'free_energy', status: 'pending' })]);
    expect(res.upserted).toBe(0);
    expect(res.keptDecisions).toBe(1);
    expect(ledger.pendingDecisions()).toHaveLength(0);
  });

  it('fail-closed autonomyTier: null, empty string, and false default to tier 2 instead of coercing to 0', () => {
    ledger.syncProposals([
      prop({ id: 'tier-null', autonomyTier: null, requiresApproval: false, suggestedTool: 'cortex_goals' }),
      prop({ id: 'tier-empty', autonomyTier: '', requiresApproval: false, suggestedTool: 'cortex_goals' }),
      prop({ id: 'tier-blank', autonomyTier: '   ', requiresApproval: false, suggestedTool: 'cortex_goals' }),
      prop({ id: 'tier-false', autonomyTier: false, requiresApproval: false, suggestedTool: 'cortex_goals' }),
      prop({ id: 'tier-zero', autonomyTier: 0, requiresApproval: false, suggestedTool: 'cortex_goals' }),
    ]);
    expect(ledger.getProposal('tier-null')?.autonomyTier).toBe(2);
    expect(ledger.getProposal('tier-empty')?.autonomyTier).toBe(2);
    expect(ledger.getProposal('tier-blank')?.autonomyTier).toBe(2);
    expect(ledger.getProposal('tier-false')?.autonomyTier).toBe(2);
    expect(ledger.getProposal('tier-zero')?.autonomyTier).toBe(0);

    const drain = ledger.drainSafePending('agent:warden');
    expect(drain.approved.map((p) => p.id)).toEqual(['tier-zero']);
  });
});
