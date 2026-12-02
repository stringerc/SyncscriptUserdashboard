/**
 * WorkstreamFlowCanvas pure logic — drag payloads, flow snapshot conversion,
 * lineage focus, UI prefs, plan normalization. Extracted verbatim; types only.
 */

import type { DragEvent } from 'react';
import type { Node, Edge, Viewport } from '@xyflow/react';
import type {
  WorkstreamFlowAssignee,
  WorkstreamFlowCheckpoint,
  WorkstreamFlowDocument,
  WorkstreamFlowEdge,
  WorkstreamFlowIntegrationBinding,
  WorkstreamFlowMilestone,
  WorkstreamFlowStep,
  WorkstreamFlowNode as FlowNode,
} from '../../types/workstream-flow';

export type AnyTask = Record<string, any>;
export const FLOW_TEMPLATE_MIME = 'application/x-syncscript-flow-template';
export const TASK_MIME = 'task';
export const SUPPORTED_DRAG_MIMES = [FLOW_TEMPLATE_MIME, TASK_MIME, 'text/plain'];
export const WORKSTREAM_UI_PREFS_KEY = 'syncscript:workstream-ui-prefs:v1';
export interface FlowTemplatePayload {
  title: string;
  description?: string;
  priority?: string;
  dueDate?: string;
  tags?: string[];
  resources?: any[];
  assignees?: any[];
  goalId?: string;
  milestones?: any[];
  integrations?: string[];
  integrationBindings?: WorkstreamFlowIntegrationBinding[];
  lineage?: {
    parentTaskId?: string;
    sourceNodeId?: string;
    sourceEntityType?: 'task' | 'milestone' | 'step' | string;
    sourceEntityId?: string;
    sourceEntityTitle?: string;
  };
}

export interface AssigneeOption {
  id: string;
  name: string;
  email?: string;
  avatar?: string;
  fallback?: string;
  role?: string;
  group?: 'agent' | 'teammate' | 'friend';
}

export interface DetailAvatarAssignee {
  id?: string;
  name: string;
  image: string;
  fallback: string;
  collaboratorType?: 'human' | 'agent';
  isExternalAgent?: boolean;
  role?: string;
  progress?: number;
  animationType?: 'glow' | 'pulse' | 'heartbeat' | 'bounce' | 'wiggle' | 'shake';
}

export const TOOLBAR_BUTTON_CLASS =
  'h-7 border-gray-700 bg-[#141923] text-gray-200 transition-colors duration-150 hover:border-gray-500 hover:bg-[#1a2130] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 disabled:opacity-50';
export const TOOLBAR_PRIMARY_BUTTON_CLASS =
  'h-7 text-white transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70';
export const INTEGRATION_CATEGORY_FILTERS = ['all', 'communication', 'productivity', 'engineering', 'crm', 'finance', 'data', 'automation', 'ai', 'support'] as const;
export const INTEGRATION_PROVIDER_FILTERS = ['all', 'native', 'universal', 'community'] as const;
export const OAUTH_PROVIDER_BY_CONNECTOR: Record<string, string> = {
  'google-calendar': 'google_calendar',
  slack: 'slack',
  github: 'github',
};

export function integrationHealthClass(health: string): string {
  if (health === 'healthy') return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200';
  if (health === 'expiring') return 'border-amber-500/40 bg-amber-500/10 text-amber-200';
  if (health === 'error') return 'border-red-500/40 bg-red-500/10 text-red-200';
  return 'border-gray-600 bg-gray-800/40 text-gray-300';
}

export function fallbackFromName(name: string): string {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((segment) => segment[0] || '')
    .join('')
    .toUpperCase();
}

export function providerAvatarFromLabel(label: string): string {
  const lower = String(label || '').toLowerCase();
  const provider =
    lower.includes('github') ? 'github'
      : lower.includes('slack') ? 'slack'
        : lower.includes('facebook') ? 'facebook'
          : lower.includes('google') ? 'google'
            : lower.includes('agent') || lower.includes('ai') || lower.includes('bot') ? 'agent'
              : lower.includes('unassigned') ? 'none'
                : 'member';
  const palette =
    provider === 'github' ? ['#111827', '#d1d5db']
      : provider === 'slack' ? ['#4a154b', '#f4e7f6']
        : provider === 'facebook' ? ['#1877f2', '#e0ecff']
          : provider === 'google' ? ['#1a73e8', '#e8f0fe']
            : provider === 'agent' ? ['#0f766e', '#ccfbf1']
              : provider === 'none' ? ['#334155', '#e2e8f0']
                : ['#1e293b', '#e2e8f0'];
  const glyph =
    provider === 'github' ? 'GH'
      : provider === 'slack' ? 'SL'
        : provider === 'facebook' ? 'FB'
          : provider === 'google' ? 'GO'
            : provider === 'agent' ? 'AI'
              : provider === 'none' ? 'NA'
                : 'ME';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="${palette[0]}"/><text x="32" y="38" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-size="18" font-weight="700" fill="${palette[1]}">${glyph}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function hasSupportedDragType(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return SUPPORTED_DRAG_MIMES.some((mime) => types.includes(mime));
}

export function readDragPayload(event: DragEvent): string {
  return (
    event.dataTransfer?.getData(FLOW_TEMPLATE_MIME) ||
    event.dataTransfer?.getData(TASK_MIME) ||
    event.dataTransfer?.getData('text/plain') ||
    ''
  );
}

export interface AiPlanTask {
  title: string;
  description?: string;
  priority?: string;
  dependsOn?: number[];
}
export type PlanningStyle = 'aggressive' | 'balanced' | 'lean';

export interface WorkstreamFlowCanvasProps {
  tasks: AnyTask[];
  projectId: string;
  projectName?: string;
  createTask: (input: any) => Promise<any>;
  updateTask: (id: string, updates: any) => Promise<any>;
  deleteTask?: (id: string) => Promise<void>;
  onSelectTaskId?: (taskId: string | null) => void;
  initialTitle?: string;
  fullViewport?: boolean;
  startBlank?: boolean;
  onUpdateProjectName?: (nextName: string) => void;
  onSaveProject?: (snapshot: WorkstreamFlowDocument) => void;
  onToggleBlankStart?: (next: boolean) => void;
}

export function parseTaskId(nodeId: string): string {
  return String(nodeId || '').replace(/^task:/, '');
}

export function toFlowSnapshot(nodes: Node[], edges: Edge[], projectId: string, viewport?: Viewport): WorkstreamFlowDocument {
  return {
    version: 1,
    projectId,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: 'eventNode',
      position: node.position,
      data: {
        taskId: String((node.data as any)?.taskId || parseTaskId(node.id)),
        title: String((node.data as any)?.title || 'Untitled task'),
        status: String((node.data as any)?.status || 'todo'),
        completed: Boolean((node.data as any)?.completed),
        priority: String((node.data as any)?.priority || ''),
        dueDate: String((node.data as any)?.dueDate || ''),
        assigneeName: String((node.data as any)?.assigneeName || ''),
        assigneeAvatar: String((node.data as any)?.assigneeAvatar || ''),
        assignees: Array.isArray((node.data as any)?.assignees) ? (node.data as any)?.assignees : [],
        milestones: normalizeMilestones(Array.isArray((node.data as any)?.milestones) ? (node.data as any)?.milestones : []),
        integrations: Array.isArray((node.data as any)?.integrations)
          ? (node.data as any).integrations.map((value: any) => String(value).trim()).filter(Boolean)
          : [],
        integrationBindings: Array.isArray((node.data as any)?.integrationBindings)
          ? (node.data as any).integrationBindings
              .map((binding: any) => ({
                connectorId: String(binding?.connectorId || '').trim(),
                connectorName: String(binding?.connectorName || '').trim(),
                provider: String(binding?.provider || 'native').trim(),
                accountId: String(binding?.accountId || '').trim() || undefined,
                accountLabel: String(binding?.accountLabel || '').trim() || undefined,
                authType: String(binding?.authType || 'oauth2').trim(),
                scopes: Array.isArray(binding?.scopes) ? binding.scopes.map((scope: any) => String(scope).trim()).filter(Boolean) : [],
                connectionStatus: String(binding?.connectionStatus || 'healthy').trim(),
                category: String(binding?.category || '').trim() || undefined,
                status: String(binding?.status || 'connected').trim(),
                mode: String(binding?.mode || 'simple').trim(),
                scope: String(binding?.scope || 'task').trim(),
                attachedAt: String(binding?.attachedAt || '').trim() || new Date().toISOString(),
              }))
              .filter((binding: WorkstreamFlowIntegrationBinding) => binding.connectorId && binding.connectorName)
          : [],
        goalId: String((node.data as any)?.goalId || ''),
        goalTitle: String((node.data as any)?.goalTitle || ''),
        ownerMode: String((node.data as any)?.ownerMode || 'human_only'),
        createdByType: String((node.data as any)?.createdByType || 'human'),
        riskLevel: String((node.data as any)?.riskLevel || 'low'),
        lineage:
          (node.data as any)?.lineage && typeof (node.data as any).lineage === 'object'
            ? {
                parentTaskId: String((node.data as any).lineage.parentTaskId || ''),
                sourceNodeId: String((node.data as any).lineage.sourceNodeId || ''),
                sourceEntityType: String((node.data as any).lineage.sourceEntityType || ''),
                sourceEntityId: String((node.data as any).lineage.sourceEntityId || ''),
                sourceEntityTitle: String((node.data as any).lineage.sourceEntityTitle || ''),
              }
            : undefined,
        promotedLineageKeys: Array.isArray((node.data as any)?.promotedLineageKeys)
          ? (node.data as any).promotedLineageKeys.map((value: any) => String(value).trim().toLowerCase()).filter(Boolean)
          : [],
        projectId,
        nodeKind: 'event',
      },
    })) as FlowNode[],
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: edge.type,
      label: typeof edge.label === 'string' ? edge.label : undefined,
      data: edge.data as any,
    })) as WorkstreamFlowEdge[],
    viewport: viewport ? { x: viewport.x, y: viewport.y, zoom: viewport.zoom } : undefined,
    updatedAt: new Date().toISOString(),
  };
}

export function toReactFlowNodes(nodes: FlowNode[]): Node[] {
  return nodes.map((node) => ({
    id: node.id,
    type: 'eventNode',
    position: node.position,
    data: node.data as unknown as Record<string, unknown>,
  }));
}

export function toReactFlowEdges(edges: WorkstreamFlowEdge[]): Edge[] {
  return edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: edge.type || 'smoothstep',
    label: edge.label,
    data: edge.data,
  }));
}

export function shallowNodeListEqual(a: Node[], b: Node[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.type !== right.type ||
      left.position.x !== right.position.x ||
      left.position.y !== right.position.y
    ) {
      return false;
    }
  }
  return true;
}

export function shallowEdgeListEqual(a: Edge[], b: Edge[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left.id !== right.id || left.source !== right.source || left.target !== right.target || left.type !== right.type) {
      return false;
    }
  }
  return true;
}

export function buildLineageFocusSet(rootNodeId: string, nodes: Node[], edges: Edge[]): Set<string> {
  const nodeIds = new Set(nodes.map((node) => node.id));
  if (!rootNodeId || !nodeIds.has(rootNodeId)) return new Set<string>();
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const edge of edges) {
    const source = String(edge.source || '');
    const target = String(edge.target || '');
    if (!source || !target) continue;
    if (!outgoing.has(source)) outgoing.set(source, []);
    if (!incoming.has(target)) incoming.set(target, []);
    outgoing.get(source)?.push(target);
    incoming.get(target)?.push(source);
  }
  const visited = new Set<string>([rootNodeId]);
  const queue: string[] = [rootNodeId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    const neighbors = [...(outgoing.get(current) || []), ...(incoming.get(current) || [])];
    for (const neighbor of neighbors) {
      if (!nodeIds.has(neighbor) || visited.has(neighbor)) continue;
      visited.add(neighbor);
      queue.push(neighbor);
    }
  }
  return visited;
}

export function lineageKeyOf(lineage: any): string {
  if (!lineage || typeof lineage !== 'object') return '';
  return [
    String(lineage.sourceNodeId || '').trim().toLowerCase(),
    String(lineage.sourceEntityType || '').trim().toLowerCase(),
    String(lineage.sourceEntityId || '').trim().toLowerCase(),
    String(lineage.sourceEntityTitle || '').trim().toLowerCase(),
  ].join('|');
}

export function lineageEntityKey(entityType: string, entityId: string, entityTitle: string): string {
  const type = String(entityType || '').trim().toLowerCase() || 'milestone';
  const id = String(entityId || '').trim().toLowerCase();
  const title = String(entityTitle || '').trim().toLowerCase();
  return `${type}:${id || title}`;
}

export function getUiPrefs(projectId: string): { compactDerivedNodes?: boolean; focusedTaskId?: string | null } {
  try {
    const raw = window.localStorage.getItem(WORKSTREAM_UI_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, any>;
    const projectPrefs = parsed?.[projectId];
    if (!projectPrefs || typeof projectPrefs !== 'object') return {};
    return {
      compactDerivedNodes:
        typeof projectPrefs.compactDerivedNodes === 'boolean' ? projectPrefs.compactDerivedNodes : undefined,
      focusedTaskId:
        typeof projectPrefs.focusedTaskId === 'string' ? projectPrefs.focusedTaskId : projectPrefs.focusedTaskId === null ? null : undefined,
    };
  } catch {
    return {};
  }
}

export function setUiPrefs(
  projectId: string,
  updates: { compactDerivedNodes?: boolean; focusedTaskId?: string | null },
): void {
  try {
    const raw = window.localStorage.getItem(WORKSTREAM_UI_PREFS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, any>) : {};
    const current = parsed?.[projectId] && typeof parsed[projectId] === 'object' ? parsed[projectId] : {};
    parsed[projectId] = {
      ...current,
      ...updates,
    };
    window.localStorage.setItem(WORKSTREAM_UI_PREFS_KEY, JSON.stringify(parsed));
  } catch {
    // non-blocking
  }
}

export function getTaskMilestones(task: AnyTask): any[] {
  if (Array.isArray(task?.milestones)) return task.milestones;
  if (Array.isArray(task?.subtasks)) return task.subtasks;
  return [];
}

export function normalizeIncomingTaskTemplate(input: Record<string, any>): FlowTemplatePayload {
  const milestones = Array.isArray(input?.milestones)
    ? input.milestones
    : Array.isArray(input?.subtasks)
      ? input.subtasks
      : [];
  const assignees = Array.isArray(input?.assignees)
    ? input.assignees
    : Array.isArray(input?.assignedTo)
      ? input.assignedTo
      : [];
  return {
    title: String(input?.title || 'Task').trim(),
    description: String(input?.description || '').trim() || undefined,
    priority: String(input?.priority || 'medium').trim().toLowerCase(),
    dueDate: String(input?.dueDate || '').trim() || undefined,
    tags: Array.isArray(input?.tags) ? input.tags : [],
    resources: Array.isArray(input?.resources) ? input.resources : [],
    assignees,
    goalId: input?.goalId ? String(input.goalId) : undefined,
    milestones,
    integrations: Array.isArray(input?.integrations)
      ? input.integrations.map((value: any) => String(value).trim()).filter(Boolean)
      : [],
    integrationBindings: Array.isArray(input?.integrationBindings)
      ? input.integrationBindings
          .map((binding: any) => ({
            connectorId: String(binding?.connectorId || '').trim(),
            connectorName: String(binding?.connectorName || '').trim(),
            provider: String(binding?.provider || 'native').trim(),
            accountId: String(binding?.accountId || '').trim() || undefined,
            accountLabel: String(binding?.accountLabel || '').trim() || undefined,
            authType: String(binding?.authType || 'oauth2').trim(),
            scopes: Array.isArray(binding?.scopes) ? binding.scopes.map((scope: any) => String(scope).trim()).filter(Boolean) : [],
            connectionStatus: String(binding?.connectionStatus || 'healthy').trim(),
            category: String(binding?.category || '').trim() || undefined,
            status: String(binding?.status || 'connected').trim(),
            mode: String(binding?.mode || 'simple').trim(),
            scope: String(binding?.scope || 'task').trim(),
            attachedAt: String(binding?.attachedAt || '').trim() || undefined,
          }))
          .filter((binding: WorkstreamFlowIntegrationBinding) => binding.connectorId && binding.connectorName)
      : [],
    lineage: input?.lineage && typeof input.lineage === 'object'
      ? {
          parentTaskId: input.lineage.parentTaskId ? String(input.lineage.parentTaskId) : undefined,
          sourceNodeId: input.lineage.sourceNodeId ? String(input.lineage.sourceNodeId) : undefined,
          sourceEntityType: input.lineage.sourceEntityType ? String(input.lineage.sourceEntityType) : undefined,
          sourceEntityId: input.lineage.sourceEntityId ? String(input.lineage.sourceEntityId) : undefined,
          sourceEntityTitle: input.lineage.sourceEntityTitle ? String(input.lineage.sourceEntityTitle) : undefined,
        }
      : undefined,
  };
}

export function getPrimaryAssigneeName(task: AnyTask): string {
  const assignees = Array.isArray(task?.assignees) ? task.assignees : [];
  const first = assignees[0];
  if (!first) return '';
  if (typeof first === 'string') return first;
  return String(first?.name || first?.email || first?.id || '');
}

export function getPrimaryAssigneeMeta(task: AnyTask): { name: string; avatar: string } {
  const assignees = Array.isArray(task?.assignees) ? task.assignees : [];
  const first = assignees[0];
  if (!first) return { name: '', avatar: '' };
  if (typeof first === 'string') return { name: first, avatar: '' };
  return {
    name: String(first?.name || first?.email || first?.id || ''),
    avatar: String(first?.avatar || first?.image || ''),
  };
}

export function normalizeAssigneeList(input: any[]): WorkstreamFlowAssignee[] {
  return input
    .map((entry): WorkstreamFlowAssignee | null => {
      if (typeof entry === 'string') {
        const name = entry.trim();
        if (!name) return null;
        return { name, avatar: providerAvatarFromLabel(name) };
      }
      const name = String(entry?.name || entry?.email || entry?.id || entry?.userId || '').trim();
      if (!name) return null;
      return {
        id: String(entry?.id || entry?.userId || '').trim() || undefined,
        name,
        avatar: String(entry?.avatar || entry?.image || '').trim() || providerAvatarFromLabel(name),
        role: String(entry?.role || '').trim() || undefined,
      };
    })
    .filter((entry): entry is WorkstreamFlowAssignee => Boolean(entry?.name));
}

export function normalizeMilestones(input: any[]): WorkstreamFlowMilestone[] {
  const source = Array.isArray(input) ? input : [];
  const milestones: WorkstreamFlowMilestone[] = [];
  for (let milestoneIndex = 0; milestoneIndex < source.length; milestoneIndex += 1) {
    const milestone = source[milestoneIndex];
    const title = String(milestone?.title || milestone?.name || '').trim();
    if (!title) continue;
    const stepSource = Array.isArray(milestone?.steps)
      ? milestone.steps
      : Array.isArray(milestone?.subtasks)
        ? milestone.subtasks
        : [];
    const steps: WorkstreamFlowMilestone['steps'] = [];
    for (let stepIndex = 0; stepIndex < stepSource.length; stepIndex += 1) {
      const step = stepSource[stepIndex];
      const stepTitle = String(step?.title || step?.name || '').trim();
      if (!stepTitle) continue;
      const stepAssignees = normalizeAssigneeList(
        Array.isArray(step?.assignees)
          ? step.assignees
          : Array.isArray(step?.assignedTo)
            ? step.assignedTo
            : step?.assignedTo
              ? [step.assignedTo]
              : [],
      );
      steps.push({
        id: String(step?.id || `step-${milestoneIndex}-${stepIndex}`),
        title: stepTitle,
        completed: Boolean(step?.completed),
        promoted: Boolean(step?.promoted),
        promotedToTaskId: String(step?.promotedToTaskId || '').trim() || undefined,
        assignees: stepAssignees,
        resources: Array.isArray(step?.resources) ? step.resources : [],
      });
    }
    const milestoneAssignees = normalizeAssigneeList(
      Array.isArray(milestone?.assignees)
        ? milestone.assignees
        : Array.isArray(milestone?.assignedTo)
          ? milestone.assignedTo
          : milestone?.assignedTo
            ? [milestone.assignedTo]
            : [],
    );
    milestones.push({
      id: String(milestone?.id || `milestone-${milestoneIndex}`),
      title,
      completed: Boolean(milestone?.completed),
      promoted: Boolean(milestone?.promoted),
      promotedToTaskId: String(milestone?.promotedToTaskId || '').trim() || undefined,
      assignees: milestoneAssignees,
      resources: Array.isArray(milestone?.resources) ? milestone.resources : [],
      steps,
    });
  }
  return milestones;
}

export function mergeMilestonePromotionState(
  previousMilestones: WorkstreamFlowMilestone[],
  incomingMilestones: WorkstreamFlowMilestone[],
): WorkstreamFlowMilestone[] {
  const previousMilestoneMap = new Map<string, WorkstreamFlowMilestone>();
  for (const milestone of previousMilestones) {
    const key = lineageEntityKey('milestone', String(milestone.id || ''), String(milestone.title || ''));
    previousMilestoneMap.set(key, milestone);
  }
  return incomingMilestones.map((milestone) => {
    const milestoneKey = lineageEntityKey('milestone', String(milestone.id || ''), String(milestone.title || ''));
    const previousMilestone = previousMilestoneMap.get(milestoneKey);
    if (!previousMilestone) return milestone;
    const previousStepMap = new Map<string, WorkstreamFlowStep>();
    for (const step of Array.isArray(previousMilestone.steps) ? previousMilestone.steps : []) {
      const key = lineageEntityKey('step', String(step.id || ''), String(step.title || ''));
      previousStepMap.set(key, step);
    }
    const mergedSteps = (Array.isArray(milestone.steps) ? milestone.steps : []).map((step) => {
      const stepKey = lineageEntityKey('step', String(step.id || ''), String(step.title || ''));
      const previousStep = previousStepMap.get(stepKey);
      if (!previousStep) return step;
      return {
        ...step,
        promoted: Boolean(step.promoted) || Boolean(previousStep.promoted),
        promotedToTaskId: step.promotedToTaskId || previousStep.promotedToTaskId,
      };
    });
    return {
      ...milestone,
      promoted: Boolean(milestone.promoted) || Boolean(previousMilestone.promoted),
      promotedToTaskId: milestone.promotedToTaskId || previousMilestone.promotedToTaskId,
      steps: mergedSteps,
    };
  });
}

export function setTemplateDragPayload(event: DragEvent<HTMLElement>, payload: FlowTemplatePayload): void {
  const json = JSON.stringify(payload);
  event.dataTransfer.setData(FLOW_TEMPLATE_MIME, json);
  event.dataTransfer.setData(TASK_MIME, json);
  event.dataTransfer.setData('text/plain', json);
  event.dataTransfer.effectAllowed = 'copy';
}

export function getOrCreateGuestAiSessionId(): string {
  const key = 'syncscript:guest-ai-session-id';
  try {
    const existing = window.localStorage.getItem(key);
    if (existing && existing.trim()) return existing;
    const next = `gs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    window.localStorage.setItem(key, next);
    return next;
  } catch {
    return `gs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function extractJsonPayload(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text.trim();
}

export function normalizePriority(input: unknown): 'high' | 'medium' | 'low' {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'high' || value === 'urgent' || value === 'critical') return 'high';
  if (value === 'low' || value === 'minor') return 'low';
  return 'medium';
}

export function cleanTaskTitle(title: string): string {
  const clean = title
    .replace(/^[\-\*\d\.\)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function inferDeterministicDependsOn(index: number, title: string, style: PlanningStyle): number[] {
  if (index <= 0) return [];
  const text = title.toLowerCase();
  if (style === 'aggressive') {
    if (/review|qa|ship|launch|deploy|handoff/.test(text)) return [Math.max(0, index - 1), Math.max(0, index - 2)].filter((v, i, arr) => arr.indexOf(v) === i);
    return [Math.max(0, index - 1)];
  }
  if (style === 'lean') {
    return index <= 1 ? [Math.max(0, index - 1)] : [];
  }
  if (/final|review|qa|ship|launch|deploy|handoff/.test(text)) {
    return [Math.max(0, index - 1)];
  }
  if (/set up|setup|define|discover|research|requirements/.test(text)) {
    return [];
  }
  if (/build|implement|create|draft|prepare/.test(text)) {
    return [Math.max(0, index - 1)];
  }
  return [Math.max(0, index - 1)];
}

export function normalizeAndRankPlan(tasks: AiPlanTask[], style: PlanningStyle): AiPlanTask[] {
  const cleaned = tasks
    .map((task, index) => {
      const title = cleanTaskTitle(String(task.title || ''));
      return {
        title,
        description: String(task.description || '').trim(),
        priority: normalizePriority(task.priority),
        dependsOn: Array.isArray(task.dependsOn)
          ? task.dependsOn
              .map((dep) => Number(dep))
              .filter((dep) => Number.isFinite(dep) && dep >= 0 && dep < index)
          : inferDeterministicDependsOn(index, title, style),
      };
    })
    .filter((task) => Boolean(task.title));

  const deduped: AiPlanTask[] = [];
  const seen = new Set<string>();
  for (const task of cleaned) {
    const key = task.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(task);
  }
  const cap = style === 'aggressive' ? 8 : style === 'lean' ? 4 : 6;
  return deduped.slice(0, cap);
}

export function buildDeterministicFallbackPlan(prompt: string, style: PlanningStyle): AiPlanTask[] {
  const clean = prompt.trim();
  if (!clean) return [];
  const splitSegments = clean
    .split(/(?:\.\s+|\n|,\s+| and then | then | -> )/i)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 6);
  if (splitSegments.length >= 2) {
    return normalizeAndRankPlan(
      splitSegments.map((title, index) => ({
        title,
        priority: 'medium',
        dependsOn: inferDeterministicDependsOn(index, title, style),
      })),
      style,
    );
  }
  const stylePlan =
    style === 'aggressive'
      ? [
          { title: `Discovery and requirements for ${clean}`, priority: 'medium', dependsOn: [] },
          { title: `Architecture and implementation plan`, priority: 'high', dependsOn: [0] },
          { title: `Build core deliverable`, priority: 'high', dependsOn: [1] },
          { title: `Integrate dependencies and edge cases`, priority: 'high', dependsOn: [2] },
          { title: `QA, launch, and handoff`, priority: 'medium', dependsOn: [3] },
        ]
      : style === 'lean'
      ? [
          { title: `Scope ${clean}`, priority: 'medium', dependsOn: [] },
          { title: `Execute ${clean}`, priority: 'high', dependsOn: [0] },
          { title: `Review and ship`, priority: 'medium', dependsOn: [1] },
        ]
      : [
          { title: `Define scope for ${clean}`, priority: 'medium', dependsOn: [] },
          { title: `Create implementation plan for ${clean}`, priority: 'high', dependsOn: [0] },
          { title: `Execute and validate ${clean}`, priority: 'high', dependsOn: [1] },
          { title: `QA, launch, and handoff`, priority: 'medium', dependsOn: [2] },
        ];
  return normalizeAndRankPlan(stylePlan, style);
}

