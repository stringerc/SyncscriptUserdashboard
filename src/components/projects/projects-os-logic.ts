/**
 * ProjectsOperatingSystem pure logic — types, status classifiers, Batch1/5
 * readiness builders, and localStorage persistence extracted verbatim from
 * ProjectsOperatingSystem.tsx (ELITE_AUDIT_2026-12 Phase 3 god-component
 * split). No JSX, no React imports.
 */
import type { ImplementationRunStatus } from '../../utils/execution-runs';
import { classifyTaskStatusLane } from '../../utils/work-linkage';

export type AnyTask = Record<string, any>;
export type AnyGoal = Record<string, any>;

export type DragPayload =
  | {
      kind: 'task';
      taskId: string;
      title: string;
    }
  | {
      kind: 'milestone';
      taskId: string;
      milestoneId: string;
      title: string;
    }
  | {
      kind: 'step';
      taskId: string;
      milestoneId: string;
      stepId: string;
      title: string;
    };

export type StatusLane = 'pending' | 'todo' | 'doing' | 'done';
export type RunFilter = 'all' | ImplementationRunStatus;
export type ProjectTab = 'overview' | 'status' | 'command';
export type Batch1ReadinessVerdict = 'go' | 'no_go';
export type Batch5RolloutGateVerdict = 'go' | 'no_go';

export interface Batch1ShadowReadiness {
  verdict: Batch1ReadinessVerdict;
  summary: string;
  checks: Array<{
    id: string;
    label: string;
    pass: boolean;
    detail: string;
  }>;
}

export interface Batch5RolloutGate {
  verdict: Batch5RolloutGateVerdict;
  summary: string;
  checks: Array<{
    id: string;
    label: string;
    pass: boolean;
    detail: string;
  }>;
}

export interface Batch1ReadinessSnapshot {
  workspaceId: string;
  capturedAt: string;
  verdict: Batch1ReadinessVerdict;
  summary: string;
  checks: Array<{
    id: string;
    label: string;
    pass: boolean;
    detail: string;
  }>;
}

export interface Batch1ReadinessCheckpoint {
  checkpointId: string;
  label: string;
  workspaceId: string;
  createdAt: string;
  status: 'candidate' | 'approved';
  readiness: Batch1ShadowReadiness;
  approvedAt?: string;
  approvedBy?: string;
  approverNote?: string;
  integrity: {
    algorithm: 'sha256';
    hash: string;
  };
}

export function runStatusClasses(status: ImplementationRunStatus): string {
  if (status === 'completed') return 'border-emerald-500/40 text-emerald-300';
  if (status === 'failed') return 'border-rose-500/40 text-rose-300';
  if (status === 'waiting_approval') return 'border-amber-500/40 text-amber-300';
  if (status === 'executing') return 'border-cyan-500/40 text-cyan-300';
  if (status === 'planning') return 'border-indigo-500/40 text-indigo-300';
  return 'border-gray-600 text-gray-300';
}

export function normalizeStatus(input: any): string {
  return String(input || '').toLowerCase().trim();
}

export function extractBlockingDependencyIds(task: AnyTask): string[] {
  const deps = Array.isArray(task?.dependencies) ? task.dependencies : [];
  return deps
    .map((dep: any) => {
      if (typeof dep === 'string') return dep;
      if (!dep || typeof dep !== 'object') return '';
      const depType = normalizeStatus(dep.type);
      if (depType && depType !== 'blocked-by' && depType !== 'blocks' && depType !== 'related') {
        return '';
      }
      return String(dep.dependsOn || dep.taskId || dep.id || '').trim();
    })
    .filter(Boolean);
}

export function getIncompleteBlockingTasks(task: AnyTask, byId: Map<string, AnyTask>): AnyTask[] {
  const dependencyIds = extractBlockingDependencyIds(task);
  return dependencyIds
    .map((id) => byId.get(id))
    .filter((dep): dep is AnyTask => dep != null && !dep.completed);
}

export function classifyTaskStatus(task: AnyTask, byId: Map<string, AnyTask>): 'pending' | 'todo' | 'doing' | 'done' {
  return classifyTaskStatusLane(task, byId);
}

export function coerceTaskProjectId(task: AnyTask): string {
  const raw = String(task?.projectId || '').trim();
  return raw || 'project-general';
}

export function safeDateDaysFromNow(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

export const SURFACE_STALE_AFTER_MS = 20 * 60_000;
export const SURFACE_CRITICAL_STALE_AFTER_MS = 45 * 60_000;
export const BATCH1_READINESS_HISTORY_KEY = 'syncscript:phase2b:batch1-readiness-history';
export const BATCH1_READINESS_CHECKPOINTS_KEY = 'syncscript:phase2b:batch1-readiness-checkpoints';

export function snapshotFreshnessLabel(capturedAt: string | null): string {
  if (!capturedAt) return 'Not observed yet';
  const ageMs = Date.now() - new Date(capturedAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'Just now';
  if (ageMs < 60_000) return 'Fresh (<1m)';
  if (ageMs < 15 * 60_000) return `Fresh (${Math.round(ageMs / 60_000)}m)`;
  return `Stale (${Math.round(ageMs / 60_000)}m)`;
}

export function dueInLabel(dueAt: string | null | undefined): string {
  if (!dueAt) return 'n/a';
  const deltaMs = new Date(dueAt).getTime() - Date.now();
  const minutes = Math.round(Math.abs(deltaMs) / 60_000);
  if (deltaMs < 0) return `Overdue ${minutes}m`;
  if (minutes < 1) return 'Due now';
  return `In ${minutes}m`;
}

export function normalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => normalizeForHash(entry));
  if (value && typeof value === 'object') {
    const record = value as unknown as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const normalized: Record<string, unknown> = {};
    for (const key of keys) {
      normalized[key] = normalizeForHash(record[key]);
    }
    return normalized;
  }
  return value;
}

export async function computeSha256Hex(payload: unknown): Promise<string> {
  const normalized = normalizeForHash(payload);
  const message = JSON.stringify(normalized);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const data = new TextEncoder().encode(message);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }
  let hash = 2166136261;
  for (let index = 0; index < message.length; index += 1) {
    hash ^= message.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fallback-${(hash >>> 0).toString(16)}`;
}

export function getTaskMilestones(task: AnyTask): any[] {
  if (Array.isArray(task?.milestones)) return task.milestones;
  if (Array.isArray(task?.subtasks)) return task.subtasks;
  return [];
}

export function buildBatch1ShadowReadiness(input: {
  taskCalendarParityPercent: number;
  crossSurfaceParityPercent: number;
  backendMirrorParityPercent: number;
  unavailableBackendDomains: string[];
  backendDomainCount: number;
}): Batch1ShadowReadiness {
  const checks = [
    {
      id: 'task_calendar_parity',
      label: 'Task-calendar parity >= 90%',
      pass: input.taskCalendarParityPercent >= 90,
      detail: `${input.taskCalendarParityPercent}%`,
    },
    {
      id: 'cross_surface_parity',
      label: 'Cross-surface parity >= 90%',
      pass: input.crossSurfaceParityPercent >= 90,
      detail: `${input.crossSurfaceParityPercent}%`,
    },
    {
      id: 'backend_mirror_parity',
      label: 'Backend mirror parity >= 90%',
      pass: input.backendMirrorParityPercent >= 90,
      detail: `${input.backendMirrorParityPercent}%`,
    },
    {
      id: 'backend_domain_availability',
      label: 'All backend mirror domains available',
      pass: input.unavailableBackendDomains.length === 0 && input.backendDomainCount === 4,
      detail:
        input.unavailableBackendDomains.length === 0
          ? `${input.backendDomainCount}/4 domains available`
          : `Unavailable: ${input.unavailableBackendDomains.join(', ')}`,
    },
  ];

  const passCount = checks.filter((check) => check.pass).length;
  const verdict: Batch1ReadinessVerdict = passCount === checks.length ? 'go' : 'no_go';
  const summary =
    verdict === 'go'
      ? 'Batch 1 shadow-readiness gates passed.'
      : `Batch 1 shadow-readiness blocked (${passCount}/${checks.length} checks passing).`;

  return {
    verdict,
    summary,
    checks,
  };
}

export function buildBatch5RolloutGate(input: {
  approvedCheckpointSelected: boolean;
  hasMigrationPlan: boolean;
  hasApplyRun: boolean;
  hasRollbackCheckpoint: boolean;
  taskCalendarParityPercent: number;
  crossSurfaceParityPercent: number;
  backendMirrorParityPercent: number;
  replayAssertionPassed: boolean;
  replayAssertionRunId: string;
  latestApplyRunId: string;
}): Batch5RolloutGate {
  const checks = [
    {
      id: 'approved_checkpoint_selected',
      label: 'Approved checkpoint selected',
      pass: input.approvedCheckpointSelected,
      detail: input.approvedCheckpointSelected ? 'selected' : 'missing',
    },
    {
      id: 'migration_plan_present',
      label: 'Migration plan generated',
      pass: input.hasMigrationPlan,
      detail: input.hasMigrationPlan ? 'present' : 'missing',
    },
    {
      id: 'migration_apply_recorded',
      label: 'Migration apply run recorded',
      pass: input.hasApplyRun,
      detail: input.hasApplyRun ? 'recorded' : 'missing',
    },
    {
      id: 'rollback_checkpoint_present',
      label: 'Rollback checkpoint linked',
      pass: input.hasRollbackCheckpoint,
      detail: input.hasRollbackCheckpoint ? 'linked' : 'missing',
    },
    {
      id: 'task_calendar_parity',
      label: 'Task-calendar parity >= 90%',
      pass: input.taskCalendarParityPercent >= 90,
      detail: `${input.taskCalendarParityPercent}%`,
    },
    {
      id: 'cross_surface_parity',
      label: 'Cross-surface parity >= 90%',
      pass: input.crossSurfaceParityPercent >= 90,
      detail: `${input.crossSurfaceParityPercent}%`,
    },
    {
      id: 'backend_mirror_parity',
      label: 'Backend mirror parity >= 90%',
      pass: input.backendMirrorParityPercent >= 90,
      detail: `${input.backendMirrorParityPercent}%`,
    },
    {
      id: 'replay_parity_assertion',
      label: 'Replay parity assertion passed',
      pass: input.replayAssertionPassed && input.replayAssertionRunId === input.latestApplyRunId,
      detail:
        input.replayAssertionPassed && input.replayAssertionRunId === input.latestApplyRunId
          ? 'passed'
          : 'missing_or_failed',
    },
  ];
  const passCount = checks.filter((check) => check.pass).length;
  const verdict: Batch5RolloutGateVerdict = passCount === checks.length ? 'go' : 'no_go';
  const summary =
    verdict === 'go'
      ? 'Batch 5 rollout gate passed (approved checkpoint + replay parity assertions).'
      : `Batch 5 rollout gate blocked (${passCount}/${checks.length} checks passing).`;
  return {
    verdict,
    summary,
    checks,
  };
}

export function readBatch1ReadinessHistory(): Batch1ReadinessSnapshot[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(BATCH1_READINESS_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const record = entry as unknown as Record<string, unknown>;
        const workspaceId = String(record.workspaceId || '').trim();
        const capturedAt = String(record.capturedAt || '').trim();
        const verdict = record.verdict === 'go' ? 'go' : 'no_go';
        const summary = String(record.summary || '').trim();
        const checks = Array.isArray(record.checks) ? (record.checks as any[]) : [];
        if (!workspaceId || !capturedAt) return null;
        return {
          workspaceId,
          capturedAt,
          verdict,
          summary,
          checks: checks.map((check) => ({
            id: String(check?.id || ''),
            label: String(check?.label || ''),
            pass: Boolean(check?.pass),
            detail: String(check?.detail || ''),
          })),
        } as Batch1ReadinessSnapshot;
      })
      .filter(Boolean) as Batch1ReadinessSnapshot[];
  } catch {
    return [];
  }
}

export function writeBatch1ReadinessHistory(entries: Batch1ReadinessSnapshot[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BATCH1_READINESS_HISTORY_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage write failures in telemetry/history path.
  }
}

export function readBatch1ReadinessCheckpoints(): Batch1ReadinessCheckpoint[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(BATCH1_READINESS_CHECKPOINTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const record = entry as unknown as Record<string, unknown>;
        const checkpointId = String(record.checkpointId || '').trim();
        const label = String(record.label || '').trim();
        const workspaceId = String(record.workspaceId || '').trim();
        const createdAt = String(record.createdAt || '').trim();
        const status = record.status === 'approved' ? 'approved' : 'candidate';
        const readiness = record.readiness as Batch1ShadowReadiness | undefined;
        const integrity = record.integrity as { algorithm?: string; hash?: string } | undefined;
        if (!checkpointId || !label || !workspaceId || !createdAt || !readiness || !integrity?.hash) return null;
        return {
          checkpointId,
          label,
          workspaceId,
          createdAt,
          status,
          readiness,
          approvedAt: record.approvedAt ? String(record.approvedAt) : undefined,
          approvedBy: record.approvedBy ? String(record.approvedBy) : undefined,
          approverNote: record.approverNote ? String(record.approverNote) : undefined,
          integrity: {
            algorithm: 'sha256',
            hash: String(integrity.hash),
          },
        } as Batch1ReadinessCheckpoint;
      })
      .filter(Boolean) as Batch1ReadinessCheckpoint[];
  } catch {
    return [];
  }
}

export function writeBatch1ReadinessCheckpoints(entries: Batch1ReadinessCheckpoint[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BATCH1_READINESS_CHECKPOINTS_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage write failures in checkpoint path.
  }
}

export function buildMilestonePatch(task: AnyTask, nextMilestones: any[]): Record<string, any> {
  if (Array.isArray(task?.milestones)) return { milestones: nextMilestones };
  if (Array.isArray(task?.subtasks)) return { subtasks: nextMilestones };
  return { milestones: nextMilestones };
}

export function getPrimaryAssigneeLabel(task: AnyTask): string {
  const assignees = Array.isArray(task?.assignees) ? task.assignees : [];
  const first = assignees[0];
  if (!first) return 'Unassigned';
  if (typeof first === 'string') return first;
  return String(first?.name || first?.email || first?.id || 'Unassigned');
}

export interface ProjectsOperatingSystemProps {
  tasks: AnyTask[];
  goals: AnyGoal[];
  updateTask: (id: string, updates: any) => Promise<any>;
  createTask: (input: any) => Promise<any>;
  deleteTask?: (id: string) => Promise<void>;
  mode?: 'projects' | 'workstream';
}
