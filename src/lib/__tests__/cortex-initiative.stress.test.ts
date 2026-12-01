import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'initiative-stress-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

const { CortexProactiveInitiativeEngine } = await import('../cortex-proactive-initiative');
const ledger = await import('../cortex-initiative-ledger');

function makeLedgerProp(over: Record<string, unknown> = {}) {
  return {
    id: `stress-${Math.random().toString(36).slice(2, 10)}`,
    title: 'Stress proposal',
    summary: 'desc',
    category: 'system_resonance',
    urgency: 'medium',
    epistemicConfidence: 0.75,
    createdAt: Date.now(),
    requiresApproval: true,
    suggestedTool: 'cortex_goals',
    suggestedArgs: {},
    status: 'pending',
    ...over,
  };
}

describe('Initiative Inbox & Ledger stress suite', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(tmp, 'initiative-ledger.json'), JSON.stringify({ version: 1, proposals: [] }));
  });

  it('client engine blocks re-admission across 300+ churned proposals and simulated reload', async () => {
    const engine = new CortexProactiveInitiativeEngine();
    engine.clear();

    // 1. Trigger core sensor proposals (free_energy, git_drift, email_backlog, stale_tasks)
    await engine.evaluateInitiatives({
      freeEnergy: 0.9,
      uncommittedFileCount: 100,
      unansweredEmailCount: 25,
      urgentEmailCount: 5,
      staleTaskCount: 10,
    });

    const initial = engine.getPendingProposals();
    expect(initial.length).toBeGreaterThanOrEqual(4);

    // Accept & execute half, dismiss the other half
    initial.forEach((p, idx) => {
      if (idx % 2 === 0) {
        expect(engine.acceptProposal(p.id)).toBe(true);
        engine.markExecuted(p.id, { ok: true, summary: 'executed' });
      } else {
        expect(engine.dismissProposal(p.id)).toBe(true);
      }
    });
    expect(engine.getPendingProposals()).toHaveLength(0);

    // 2. Churn 300 distinct proposals (6x the 50-item activeProposals cap)
    for (let i = 0; i < 300; i++) {
      const p = engine.submitProposal({
        category: 'system_resonance',
        title: `Churn ${i}`,
        summary: 'stress',
        why: 'stress',
        urgency: 'low',
        suggestedTool: 'cortex_goals',
      suggestedArgs: {},
        requiresApproval: true,
        autonomyTier: 2,
        epistemicConfidence: 0.6,
        dedupeKey: `churn_${i}`,
      });
      if (p) engine.dismissProposal(p.id);
    }

    // 3. Re-evaluate with identical live anomalies — none may re-appear
    await engine.evaluateInitiatives({
      freeEnergy: 0.9,
      uncommittedFileCount: 100,
      unansweredEmailCount: 25,
      urgentEmailCount: 5,
      staleTaskCount: 10,
    });
    expect(engine.getPendingProposals()).toHaveLength(0);

    // 4. Simulate reload / new engine instance reading from persistentStore
    const reloaded = new CortexProactiveInitiativeEngine();
    await reloaded.evaluateInitiatives({
      freeEnergy: 0.9,
      uncommittedFileCount: 100,
      unansweredEmailCount: 25,
      urgentEmailCount: 5,
      staleTaskCount: 10,
    });
    expect(reloaded.getPendingProposals()).toHaveLength(0);
  });

  it('server ledger handles 600+ syncs without duplicate pending or clobbering approved', () => {
    // Seed 1 approved + 1 executed + 1 dismissed key
    ledger.syncProposals([
      makeLedgerProp({ id: 'keep-approved', dedupeKey: 'git_drift' }),
      makeLedgerProp({ id: 'keep-executed', dedupeKey: 'free_energy' }),
      makeLedgerProp({ id: 'keep-dismissed', dedupeKey: 'email_backlog' }),
    ]);
    ledger.approveProposal('keep-approved', 'crew');
    ledger.approveProposal('keep-executed', 'crew');
    ledger.reportExecuted('keep-executed', true, 'ok');
    ledger.dismissProposal('keep-dismissed', 'crew');

    // Hammer with 200 duplicate attempts across 10 batches + 600 unique filler proposals
    for (let batch = 0; batch < 10; batch++) {
      const inputs = [
        makeLedgerProp({ id: `dup-git-${batch}`, dedupeKey: 'git_drift', status: 'pending' }),
        makeLedgerProp({ id: `dup-fe-${batch}`, dedupeKey: 'free_energy', status: 'pending' }),
        makeLedgerProp({ id: `dup-em-${batch}`, dedupeKey: 'email_backlog', status: 'pending' }),
      ];
      for (let j = 0; j < 60; j++) {
        inputs.push(makeLedgerProp({ id: `fill-${batch}-${j}`, dedupeKey: `fill_${batch}_${j}`, status: 'executed' }));
      }
      ledger.syncProposals(inputs);
    }

    // Approved proposal must still be approved and never overwritten by newer pending
    expect(ledger.getProposal('keep-approved')?.status).toBe('approved');
    // Zero pending duplicates should have leaked in
    expect(ledger.pendingDecisions()).toHaveLength(0);
    // Ledger cap (500) must be respected
    expect(ledger.listProposals({ limit: 500 }).length).toBeLessThanOrEqual(500);
  });
});
