import { describe, it, expect } from 'vitest';
import { extractTaskResources, resourcesConflict, findTaskConflicts, conflictAdvisoryBlock } from '../cortex-agents/resource-conflicts';

describe('extractTaskResources — deterministic footprint', () => {
  it('outputPath/file/path inputs become write targets', () => {
    const r = extractTaskResources({ kind: 'build', input: { outputPath: '/a/b/out.md', file: 'rel.json' } });
    expect(r.writes.has('/a/b/out.md')).toBe(true);
    expect([...r.writes].some((w) => w.endsWith('rel.json'))).toBe(true);
  });

  it('instruction write-verb + filename becomes a write target', () => {
    const r = extractTaskResources({ kind: 'build', input: { instruction: 'Create REPORT.md summarizing the audit findings' } });
    expect([...r.writes].some((w) => w.endsWith('REPORT.md'))).toBe(true);
  });

  it('review-kind files inputs become read sources, not writes', () => {
    const r = extractTaskResources({ kind: 'review', input: { files: ['/src/a.ts', '/src/b.ts'] } });
    expect(r.reads.has('/src/a.ts')).toBe(true);
    expect(r.writes.size).toBe(0);
  });

  it('non-review files inputs are treated as deliverables', () => {
    const r = extractTaskResources({ kind: 'doc', input: { files: ['deliverable.md'] } });
    expect([...r.writes].some((w) => w.endsWith('deliverable.md'))).toBe(true);
  });

  it('explicit resources: paths normalize, opaque ids namespace, read: marks source', () => {
    const r = extractTaskResources({
      kind: 'build',
      input: {
        resources: ['/repo/cal.ics', 'calendar-event-42', 'read:shared-notes.md'],
        workspace: '/repo',
      },
    });
    expect(r.writes.has('/repo/cal.ics')).toBe(true);
    expect(r.writes.has('res:calendar-event-42')).toBe(true);
    expect(r.reads.has('/repo/shared-notes.md')).toBe(true);
  });

  it('pre-planned steps mine args for path and id targets', () => {
    const r = extractTaskResources({
      kind: 'build',
      input: {
        workspace: '/repo',
        steps: [
          { tool: 'write_file', args: { path: 'out/report.md', content: 'x' } },
          { tool: 'mcp_call', args: { eventId: 'evt-777', calendarId: 'cal-1' } },
        ],
      },
    });
    expect(r.writes.has('/repo/out/report.md')).toBe(true);
    expect(r.writes.has('res:eventid:evt-777')).toBe(true);
    expect(r.writes.has('res:calendarid:cal-1')).toBe(true);
  });

  it('never throws on malformed input', () => {
    expect(() => extractTaskResources({ kind: 'x', input: null as any })).not.toThrow();
    expect(extractTaskResources({}).writes.size).toBe(0);
  });
});

describe('resourcesConflict — hard vs soft', () => {
  const w = (p: string) => ({ writes: new Set([p]), reads: new Set<string>() });
  const r = (p: string) => ({ writes: new Set<string>(), reads: new Set([p]) });

  it('write∩write → hard', () => {
    expect(resourcesConflict(w('/x.md'), w('/x.md')).hard).toBe(true);
  });
  it('write∩read → soft (shared but not hard)', () => {
    const c = resourcesConflict(w('/x.md'), r('/x.md'));
    expect(c.hard).toBe(false);
    expect(c.shared.length).toBe(1);
  });
  it('read∩read → nothing', () => {
    expect(resourcesConflict(r('/x.md'), r('/x.md')).shared.length).toBe(0);
  });
});

describe('findTaskConflicts + advisory', () => {
  it('detects overlap against running tasks, skips self', () => {
    const running = [{
      id: 'task-aaa', agentId: 'builder', kind: 'build',
      resources: extractTaskResources({ kind: 'build', input: { outputPath: '/repo/SAME.md' } }),
    }];
    const candidate = { id: 'task-bbb', agentId: 'scribe', kind: 'doc', input: { instruction: 'write /repo/SAME.md now' } };
    const conflicts = findTaskConflicts(candidate, running);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].hard).toBe(true);
    expect(conflicts[0].agentId).toBe('builder');
  });

  it('advisory block names the conflicting sibling', () => {
    const block = conflictAdvisoryBlock([{ taskId: 'task-xyz123', agentId: 'builder', kind: 'build', hard: false, shared: ['w/r:/repo/a.ts'] }]);
    expect(block).toContain('builder/build');
    expect(block).toContain('LIVE CONFLICTS');
  });
});
