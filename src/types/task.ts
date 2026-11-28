/**
 * Rich Text Content
 * Structured rich text for comments
 */
export interface RichTextContent {
  type: 'paragraph' | 'heading' | 'list' | 'code' | 'quote';
  content?: string;
  children?: RichTextContent[];
  
  // Formatting
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  code?: boolean;
  
  // Links and mentions
  link?: string;
  mention?: {
    userId: string;
    userName: string;
  };
}

// ==================== PHASE 5: TASK AUTOMATION & SMART FEATURES ====================

/**
 * Recurrence Pattern
 * How often a task repeats
 */
export type RecurrencePattern = 
  | 'daily'
  | 'weekly'
  | 'biweekly'
  | 'monthly'
  | 'quarterly'
  | 'yearly'
  | 'custom';

/**
 * Recurrence End Condition
 * When recurring task stops
 */
export interface RecurrenceEnd {
  type: 'never' | 'after_occurrences' | 'on_date';
  occurrences?: number;        // For 'after_occurrences'
  endDate?: string;            // For 'on_date' - ISO date
}

/**
 * Recurring Task Configuration
 * Settings for repeating tasks
 */
export interface RecurringTaskConfig {
  id: string;
  taskTemplateId: string;      // Template to create from
  enabled: boolean;
  
  // Recurrence pattern
  pattern: RecurrencePattern;
  interval: number;            // Every N days/weeks/months
  daysOfWeek?: number[];       // 0-6 for Sunday-Saturday (weekly)
  dayOfMonth?: number;         // 1-31 (monthly)
  monthOfYear?: number;        // 1-12 (yearly)
  
  // Timing
  startDate: string;           // ISO date
  endCondition: RecurrenceEnd;
  
  // Auto-creation settings
  createInAdvanceDays: number; // Create N days before due
  autoAssign: boolean;
  autoAssignees?: string[];    // User IDs
  
  // Metadata
  createdBy: string;
  createdAt: string;
  lastOccurrenceDate?: string; // Last created instance
  nextOccurrenceDate?: string; // Next scheduled instance
  totalOccurrences: number;    // Count of instances created
}

/**
 * Automation Rule Trigger
 * What triggers an automation
 */
export type AutomationTrigger =
  | 'task_created'
  | 'task_updated'
  | 'task_completed'
  | 'task_assigned'
  | 'due_date_approaching'
  | 'task_overdue'
  | 'comment_added'
  | 'milestone_completed'
  | 'dependency_completed'
  | 'tag_added'
  | 'priority_changed';

/**
 * Automation Rule Condition
 * Conditions that must be met
 */
export interface AutomationCondition {
  field: 'priority' | 'assignee' | 'tags' | 'dueDate' | 'title' | 'description';
  operator: 'equals' | 'contains' | 'startsWith' | 'endsWith' | 'greaterThan' | 'lessThan';
  value: any;
}

/**
 * Automation Rule Action
 * What happens when rule triggers
 */
export interface AutomationAction {
  type: 
    | 'assign_user'
    | 'set_priority'
    | 'add_tag'
    | 'set_due_date'
    | 'add_watcher'
    | 'send_notification'
    | 'create_subtask'
    | 'move_to_milestone'
    | 'add_comment'
    | 'duplicate_task';
  
  params: Record<string, any>; // Action-specific parameters
}

/**
 * Automation Rule
 * Complete automation workflow
 */
export interface AutomationRule {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  
  // Rule definition
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  
  // Scope
  teamId?: string;             // Apply to specific team
  applyToNewTasks: boolean;
  applyToExistingTasks: boolean;
  
  // Metadata
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
  lastTriggeredAt?: string;
  triggerCount: number;        // How many times executed
}

/**
 * Smart Suggestion Type
 */
export type SuggestionType =
  | 'auto_assign'
  | 'due_date'
  | 'priority'
  | 'tags'
  | 'dependencies'
  | 'milestones'
  | 'similar_tasks'
  | 'resource_optimization'
  | 'workload_balance';

/**
 * Smart Task Suggestion
 * AI-generated recommendations
 */
export interface SmartSuggestion {
  id: string;
  type: SuggestionType;
  taskId?: string;             // Task this applies to (or null for general)
  
  // Suggestion content
  title: string;
  description: string;
  confidence: number;          // 0-100 confidence score
  reasoning: string;           // Why this suggestion
  
  // Suggested changes
  suggestedAction: AutomationAction;
  
  // Metadata
  createdAt: string;
  applied: boolean;
  appliedAt?: string;
  dismissed: boolean;
  dismissedAt?: string;
}

/**
 * Task Prediction
 * ML-based predictions
 */
export interface TaskPrediction {
  taskId: string;
  
  // Completion predictions
  predictedCompletionDate: string;    // ISO date
  completionProbability: number;      // 0-100
  riskLevel: 'low' | 'medium' | 'high';
  
  // Time predictions
  estimatedHours: number;
  confidenceInterval: {
    min: number;
    max: number;
  };
  
  // Based on historical data
  similarTasksCompleted: number;
  averageCompletionTime: number;      // Days
  
  // Risk factors
  riskFactors: Array<{
    factor: string;
    impact: 'low' | 'medium' | 'high';
    description: string;
  }>;
  
  generatedAt: string;
}

/**
 * Workload Analysis
 * Team member workload insights
 */
export interface WorkloadAnalysis {
  userId: string;
  userName: string;
  
  // Current workload
  activeTasks: number;
  totalEstimatedHours: number;
  utilizationPercentage: number;      // 0-100+
  
  // Capacity
  availableHours: number;
  overloaded: boolean;
  
  // Upcoming
  dueSoon: number;                    // Tasks due in next 7 days
  overdue: number;
  
  // Recommendations
  canTakeMore: boolean;
  suggestedCapacity: number;          // How many more tasks
  
  generatedAt: string;
}

/**
 * Auto-Assignment Strategy
 * How to auto-assign tasks
 */
export type AssignmentStrategy =
  | 'round_robin'              // Rotate through team members
  | 'least_busy'               // Assign to member with fewest tasks
  | 'skill_match'              // Match based on tags/keywords
  | 'workload_balance'         // Balance estimated hours
  | 'previous_similar';        // Assign to who did similar tasks

/**
 * Auto-Assignment Configuration
 */
export interface AutoAssignmentConfig {
  id: string;
  enabled: boolean;
  teamId: string;
  
  // Strategy
  strategy: AssignmentStrategy;
  fallbackStrategy?: AssignmentStrategy;
  
  // Filters
  applyToTags?: string[];
  applyToPriorities?: Priority[];
  excludeMembers?: string[];
  
  // Skill matching (for skill_match strategy)
  skillKeywords?: Record<string, string[]>; // userId -> keywords
  
  // Limits
  maxTasksPerMember?: number;
  maxHoursPerMember?: number;
  
  // Metadata
  createdBy: string;
  createdAt: string;
  assignmentCount: number;
}

/**
 * Task Template (Enhanced)
 * Reusable task structure for automation
 */
export interface TaskTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  icon: string;
  
  // Template content
  titleTemplate: string;         // Can include {{variables}}
  descriptionTemplate: string;
  priority: Priority;
  estimatedHours?: number;
  color?: string;
  defaultPriority?: Priority | string;
  defaultDurationDays?: number;
  defaultTitle?: string;
  defaultDescription?: string;
  defaultEnergyLevel?: string;
  tags?: string[];
  
  // Structure
  milestones: Array<{
    id?: string;
    title: string;
    description?: string;
    estimatedDays?: number;
    targetDate?: string;
    completed?: boolean;
    steps: Array<{ id?: string; title: string; completed?: boolean; estimatedMinutes?: number }>;
  }>;
  
  // Automation
  autoAssign?: boolean;
  defaultAssignees?: string[];
  dueDateOffset?: number;        // Days from creation
  
  // Usage stats
  usageCount: number;
  createdBy: string;
  createdAt: string;
  isPublic: boolean;
}

/**
 * Workflow Template
 * Pre-configured automation workflow
 */
export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  category: 'development' | 'marketing' | 'sales' | 'hr' | 'finance' | 'general';
  icon: string;
  
  // Workflow steps
  rules: Omit<AutomationRule, 'id' | 'createdBy' | 'createdAt'>[];
  
  // Suggested settings
  recommendedFor: string[];      // Team types
  difficulty: 'beginner' | 'intermediate' | 'advanced';
  
  // Metadata
  usageCount: number;
  rating?: number;
  isOfficial: boolean;           // From SyncScript team
}

/**
 * Smart Notification
 * Context-aware notification
 */
export interface SmartNotification {
  id: string;
  userId: string;
  
  // Notification content
  type: 'suggestion' | 'alert' | 'reminder' | 'insight';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  
  title: string;
  message: string;
  actionLabel?: string;
  actionUrl?: string;
  
  // Context
  taskId?: string;
  relatedItems?: Array<{
    type: 'task' | 'comment' | 'activity';
    id: string;
  }>;
  
  // Smart timing
  deliveryTime?: string;         // ISO datetime - when to show
  expiresAt?: string;            // Auto-dismiss after
  
  // State
  read: boolean;
  readAt?: string;
  dismissed: boolean;
  dismissedAt?: string;
  actionTaken: boolean;
  
  createdAt: string;
}

/**
 * Automation Execution Log
 * Track automation runs
 */
export interface AutomationLog {
  id: string;
  ruleId: string;
  ruleName: string;
  
  // Execution
  triggeredAt: string;
  triggeredBy?: string;          // User who triggered (or 'system')
  taskId?: string;
  
  // Result
  status: 'success' | 'failed' | 'partial';
  actionsExecuted: number;
  actionsFailed: number;
  
  // Details
  conditions: Array<{
    field: string;
    passed: boolean;
  }>;
  
  actions: Array<{
    type: string;
    status: 'success' | 'failed';
    error?: string;
  }>;
  
  errorMessage?: string;
}
// ============================================================================
// TEAM TASK DOMAIN (Phase 1-4)
// Shapes reconstructed from consumers: MockTaskRepository, TasksContext,
// team components, taskFilters/taskAnalytics/taskDependencies utilities.
// ============================================================================

export type Priority = 'urgent' | 'high' | 'medium' | 'low';

export type EnergyLevel = 'low' | 'medium' | 'high' | 'peak';

export type TaskStatus =
  | 'todo'
  | 'in-progress'
  | 'review'
  | 'done'
  | 'completed'
  | 'blocked'
  | 'cancelled';

export interface TaskCollaborator {
  id?: string;
  userId?: string;
  name: string;
  image?: string;
  fallback?: string;
  progress?: number;
  animationType?: string;
  status?: string;
  role?: string;
}

export interface TaskAssignee {
  id?: string;
  userId?: string;
  name: string;
  image?: string;
  fallback?: string;
}

export interface TaskSubtask {
  id: string;
  title: string;
  completed: boolean;
  completedBy?: string | null;
  completedAt?: string | null;
}

export interface AIScheduleSuggestion {
  day: string;
  time: string;
  reason: string;
}

export interface TaskMilestoneStep {
  id?: string;
  title: string;
  completed?: boolean;
  completedAt?: string;
  energyAwarded?: boolean;
  assignedTo?: TaskAssignee;
}

export interface TaskMilestone {
  id?: string;
  tempId?: string;
  title: string;
  description?: string;
  completed?: boolean;
  completedAt?: string;
  targetDate?: string;
  energyAwarded?: boolean;
  progress?: number;
  steps?: TaskMilestoneStep[];
  assignedTo?: TaskAssignee[];
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  priority: Priority;
  status: TaskStatus;
  completed: boolean;
  completedAt?: string | null;
  energyLevel?: EnergyLevel;
  estimatedTime?: string;
  dueDate?: string;
  dueTime?: string;
  scheduledTime?: string | null;
  progress?: number;
  tags?: string[];
  resonanceScore?: number;
  assignee?: string;
  estimatedDuration?: number;
  category?: string;
  location?: string;
  aiSuggestion?: AIScheduleSuggestion;
  collaborators?: TaskCollaborator[];
  subtasks?: TaskSubtask[];
  milestones?: TaskMilestone[];
  assignedTo?: TaskAssignee[];
  teamId?: string;
  team?: { id?: string; name: string; color?: string };
  isPrivate?: boolean;
  energyAwarded?: boolean;
  createdAt: string;
  updatedAt?: string;
  createdBy?: string;
}

// ---------- Inputs ----------

export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: Priority;
  status?: TaskStatus;
  energyLevel?: EnergyLevel;
  estimatedTime?: string;
  dueDate?: string;
  scheduledTime?: string;
  progress?: number;
  tags?: string[];
  location?: string;
  teamId?: string;
}

export type UpdateTaskInput = Partial<Omit<Task, 'id' | 'createdAt' | 'createdBy'>>;

/** Simplified recurrence shape used by the team task creation modal. */
export interface SimpleRecurringConfig {
  enabled: boolean;
  frequency?: 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';
  days?: number[];
  interval?: number;
}

export interface CreateTeamTaskInput {
  teamId: string;
  title: string;
  description?: string;
  priority: Priority;
  energyLevel: EnergyLevel;
  estimatedTime: string;
  dueDate: string;
  tags?: string[];
  location?: string;
  assignedTo?: string[];
  milestones?: Array<Omit<TaskMilestone, 'id'>>;
  recurringConfig?: SimpleRecurringConfig;
}

export interface DeleteTaskInput {
  taskId: string;
  archiveInstead?: boolean;
  deleteReason?: string;
  cascadeDelete?: boolean;
}

// ---------- Repository-level filters ----------

export interface TaskFilters {
  priority?: Priority | 'all';
  energyLevel?: EnergyLevel | 'all';
  status?: TaskStatus | 'all';
  tag?: string | 'all';
  scheduled?: boolean;
  completed?: boolean;
  searchQuery?: string;
}

// ---------- UI filter config (taskFilters.ts / TaskFilterPanel) ----------

export interface TaskFilterConfig {
  searchQuery?: string;
  completed?: boolean | 'all';
  priorities?: Priority[];
  energyLevels?: EnergyLevel[];
  tags?: string[];
  tagMatchMode?: 'any' | 'all';
  assignedTo?: string[];
  unassigned?: boolean;
  dueToday?: boolean;
  dueThisWeek?: boolean;
  overdue?: boolean;
  dueDateRange?: { start?: string; end?: string };
  hasMilestones?: boolean;
  milestoneProgress?: { min?: number; max?: number };
  sortBy?: 'dueDate' | 'priority' | 'createdAt' | 'progress' | 'title';
  sortOrder?: 'asc' | 'desc';
}

// ---------- Validation / history ----------

export interface TaskValidationResult {
  valid: boolean;
  errors: Array<{ field: string; message: string }>;
}

export interface TaskEditHistoryChange {
  field: string;
  oldValue: unknown;
  newValue: unknown;
}

export interface TaskEditHistory {
  id: string;
  taskId: string;
  editedBy: string;
  editedByName: string;
  timestamp: string;
  changes: TaskEditHistoryChange[];
}

// ---------- Comments / activity / watchers ----------

export type CommentReactionType = '👍' | '❤️' | '🎉' | '😄' | '👀' | '🚀';

export interface CommentReaction {
  id?: string;
  emoji: CommentReactionType;
  userId: string;
  userName: string;
}

export interface TaskComment {
  id: string;
  taskId?: string;
  parentCommentId?: string | null;
  content: string;
  authorId: string;
  authorName: string;
  authorImage?: string;
  authorFallback?: string;
  mentions?: string[];
  reactions: CommentReaction[];
  isEdited?: boolean;
  isPinned?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export type TaskActivityType =
  | 'created'
  | 'updated'
  | 'completed'
  | 'reopened'
  | 'assigned'
  | 'unassigned'
  | 'priority_changed'
  | 'due_date_changed'
  | 'milestone_added'
  | 'milestone_completed'
  | 'step_added'
  | 'step_completed'
  | 'comment_added'
  | 'attachment_added'
  | 'dependency_added'
  | 'dependency_removed'
  | 'watcher_added'
  | 'watcher_removed';

export interface TaskActivity {
  id: string;
  taskId?: string;
  type: TaskActivityType;
  description: string;
  userId?: string;
  userName?: string;
  userImage?: string;
  userFallback?: string;
  metadata?: Record<string, unknown>;
  timestamp: string;
}

export interface TaskWatcher {
  id?: string;
  taskId?: string;
  userId: string;
  addedAt?: string;
  addedBy?: string;
  userName: string;
  userImage?: string;
  userFallback?: string;
  notifyOnComments?: boolean;
  notifyOnStatusChange?: boolean;
  notifyOnAssignment?: boolean;
  watchingSince?: string;
}

// ---------- Dependencies / critical path ----------

export type DependencyType =
  | 'finish-to-start'
  | 'start-to-start'
  | 'finish-to-finish'
  | 'start-to-finish';

export interface TaskDependency {
  id: string;
  taskId?: string;
  dependentTaskId: string;
  dependsOnTaskId: string;
  /** @deprecated legacy alias for dependsOnTaskId */
  fromTaskId?: string;
  /** @deprecated legacy alias for dependentTaskId */
  toTaskId?: string;
  createdAt?: string;
  createdBy?: string;
  dependsOn?: string;
  type: DependencyType;
  lag?: number;
}

export type DependencyConflictType =
  | 'circular'
  | 'missing-dates'
  | 'date-mismatch'
  | 'overdue-blocker';

export interface DependencyConflict {
  id: string;
  type: DependencyConflictType;
  severity: 'error' | 'warning' | 'info';
  affectedTaskIds: string[];
  message: string;
  suggestion?: string;
}

export interface CriticalPathNode {
  taskId: string;
  taskTitle: string;
  startDate: string;
  endDate: string;
  duration: number;
  slack: number;
  isCritical: boolean;
  predecessors: string[];
  successors: string[];
}

export interface CriticalPathAnalysis {
  criticalPath: CriticalPathNode[];
  totalDuration: number;
  projectStartDate: string;
  projectEndDate: string;
  criticalTasks: string[];
  generatedAt: string;
}

export interface TaskSchedule {
  taskId: string;
  earliestStart: string;
  latestStart: string;
  earliestFinish: string;
  latestFinish: string;
  totalSlack: number;
  freeSlack: number;
  isCritical: boolean;
}

// ---------- Timeline view ----------

export interface TimelineTask {
  id: string;
  title: string;
  description?: string;
  startDate: string;
  endDate: string;
  completed: boolean;
  progress?: number;
  priority?: Priority;
  isCritical?: boolean;
  slack?: number;
  duration?: number;
  dependencies?: string[];
  assignedTo?: TaskAssignee[];
}

export interface TimelineViewConfig {
  viewMode: 'day' | 'week' | 'month' | 'quarter';
  showWeekends: boolean;
  showCriticalPath: boolean;
  showDependencies: boolean;
  showSlack: boolean;
  zoomLevel: number;
  groupBy: 'none' | 'assignee' | 'priority' | string;
}

// ---------- Templates ----------

export interface TemplateCategory {
  id: string;
  name: string;
  description?: string;
  icon: string;
  color?: string;
}

// ---------- Analytics ----------

export interface TaskAnalyticsOverview {
  totalTasks: number;
  completedTasks: number;
  completionRate: number;
  totalMilestones: number;
  completedMilestones: number;
  totalSteps: number;
  completedSteps: number;
  totalEnergyEarned: number;
  averageCompletionTime: number;
  overdueCount: number;
}

export interface CompletionTrendPoint {
  date: string;
  tasksCompleted: number;
  milestonesCompleted: number;
  stepsCompleted: number;
  energyEarned: number;
}

export interface PriorityDistribution {
  priority: Priority;
  count: number;
  completed: number;
  completionRate: number;
  energyEarned: number;
}

export interface MemberProductivity {
  userId: string;
  userName: string;
  userImage?: string;
  userFallback?: string;
  tasksAssigned: number;
  tasksCompleted: number;
  milestonesCompleted: number;
  stepsCompleted: number;
  energyEarned: number;
  completionRate: number;
  averageCompletionTime: number;
}

export interface MilestoneVelocity {
  weekNumber: number;
  weekLabel: string;
  milestonesPlanned: number;
  milestonesCompleted: number;
  velocity: number;
}

export interface EnergyAttribution {
  source: 'tasks' | 'milestones' | 'steps' | string;
  label: string;
  energy: number;
  percentage: number;
  count: number;
}

export interface TimeToCompletion {
  taskId: string;
  taskTitle: string;
  createdAt: string;
  completedAt: string;
  daysToComplete: number;
  priority: Priority;
}

export interface TaskAnalytics {
  overview: TaskAnalyticsOverview;
  completionTrend: CompletionTrendPoint[];
  priorityDistribution: PriorityDistribution[];
  memberProductivity: MemberProductivity[];
  milestoneVelocity: MilestoneVelocity[];
  energyAttribution: EnergyAttribution[];
  timeToCompletion: TimeToCompletion[];
  generatedAt: string;
}
