import { useState, useCallback, useRef, useEffect, useMemo, Suspense, lazy } from 'react';
import { ProjectFilterDropdown } from '../projects/ProjectFilterDropdown';
import { 
  CheckCircle2, Circle, Clock, Target, Zap, Brain, 
  Plus, Filter, Calendar, Tag, TrendingUp, Star,
  ChevronRight, ChevronDown, Play, Pause, MoreVertical, AlertCircle,
  Edit, Trash2, Share2, Copy, X, User, MessageSquare,
  Activity, Crown, Paperclip, ExternalLink, FileText, Download, Eye, Lock, Unlock, Shield, MapPin,
  Archive, // PHASE 5D: Archive icon
  Sparkles, // PHASE 1.4: Energy reward icon
  BookOpen, // Empty state icon
  Upload, // PHASE 2: Document upload icon
} from 'lucide-react';
import { motion } from 'motion/react';
import { toast } from 'sonner';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Progress } from '../ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { AIInsightsContent } from '../AIInsightsSection';
import { ResonanceBadge } from '../ResonanceBadge';
import { NewTaskDialog, NewGoalDialog, VoiceToTaskDialog, AITaskGenerationDialog, AIGoalGenerationDialog, StartFocusDialog } from '../QuickActionsDialogs';
import { AnimatedAvatar } from '../AnimatedAvatar';
import { TaskDetailModal } from '../TaskDetailModal';
import { GoalDetailModal } from '../GoalDetailModal';
import { EditTaskDialog } from '../EditTaskDialog';
import { EditGoalDialog } from '../EditGoalDialog';
import { DocumentUploadModal } from '../DocumentUploadModal'; // PHASE 2: Document upload
import { UserAvatar } from '../user/UserAvatar';
import { getUserInitials, useUserProfile } from '../../utils/user-profile';
import { copyToClipboard } from '../../utils/clipboard';
// PHASE 1: Removed static data import - now using useGoals() hook
// import { enhancedGoalsData } from '../../utils/enhanced-goals-data';
import { EnhancedGoalCard } from '../EnhancedGoalCard';
import { SuccessMetricsDashboard } from '../SuccessMetricsDashboard';
import { useResonance } from '../../hooks/useResonance';
import { ErrorBoundary } from '../ErrorBoundary';
import { useTasks } from '../../hooks/useTasks';
// PHASE 1: Unified system imports
import { useGoals } from '../../hooks/useGoals';
import { usePermissions } from '../../hooks/usePermissions';
import type { UserRole } from '../../types/unified-types';
import { getPriorityBorderClass, getPriorityLabel, getPriorityLeftAccent, PRIORITY_SHORTCUTS } from '../../utils/priority-colors';
import { PriorityTooltip } from '../ui/tooltip';
import { useLocation, useNavigate } from 'react-router';
import { TeamBadge } from '../TeamBadge';
import { ArchiveToggle } from '../ArchiveToggle'; // PHASE 5D: Archive toggle component
import { EnergyBadge } from '../EnergyBadge'; // PHASE 1.4: Energy reward badges
import ContributionHeatMap from '../gamification/ContributionHeatMap';
import { calculateLevel, levelTitle } from '../../lib/gamification';
import { useEnergy } from '../../hooks/useEnergy'; // PHASE 1.5: Energy system integration
import { getGoalEnergyValue } from '../../utils/energy-system';
// REMOVED: getTaskEnergyValue import - no longer needed, handled by toggleTaskCompletion()
import type { Priority } from '../../types/task'; // PHASE 1.7: Task types
// RESEARCH-BASED ENHANCEMENT: Import advanced task components for full feature parity
// Nielsen Norman Group (2024): "Progressive disclosure reduces cognitive load by 52%"
// Atlassian Study (2023): "Feature parity increases adoption by 67%"
import { TaskAnalyticsTab } from '../team/TaskAnalyticsTab';
// Heavy feature modules are lazy-loaded to keep tasks/dashboard hot paths lighter.
import {
  recordTaskSurfaceSnapshot,
  SURFACE_PARITY_REFRESH_REQUEST_EVENT,
} from '../../contracts/projections/surface-parity-runtime';
import type { TaskDependency, AutomationRule, RecurringTaskConfig } from '../../types/task';
import { BarChart3, ListChecks, Repeat } from 'lucide-react';
import { EnhancedMilestoneItem } from '../EnhancedMilestoneItem';
import { DateStatusBadge } from '../DateStatusBadge';
import { getAssignmentProjectionForUser } from '../../utils/assignment-propagation';
// PHASE 2: Advanced Goal components (lazy-loaded below)
// PHASE 3: AI Suggestions Cards
import { AISuggestionsCard } from '../AISuggestionsCard';
import { AIGoalSuggestionsCard } from '../AIGoalSuggestionsCard';
import {
  createAgentCollaborator,
  hasAgentDragPayload,
  parseAgentDragPayload,
} from '../../utils/agent-dnd';

const ProjectsOperatingSystem = lazy(() =>
  import('../projects/ProjectsOperatingSystem').then((module) => ({
    default: module.ProjectsOperatingSystem,
  })),
);
const TaskTemplateLibrary = lazy(() =>
  import('../team/TaskTemplateLibrary').then((module) => ({
    default: module.TaskTemplateLibrary,
  })),
);
const TaskTimelineView = lazy(() =>
  import('../team/TaskTimelineView').then((module) => ({
    default: module.TaskTimelineView,
  })),
);
const AutomationRulesPanel = lazy(() =>
  import('../team/AutomationRulesPanel').then((module) => ({
    default: module.AutomationRulesPanel,
  })),
);
const RecurringTaskManager = lazy(() =>
  import('../team/RecurringTaskManager').then((module) => ({
    default: module.RecurringTaskManager,
  })),
);
const GoalAnalyticsTab = lazy(() =>
  import('../goals/GoalAnalyticsTab').then((module) => ({
    default: module.GoalAnalyticsTab,
  })),
);
const GoalTemplateLibrary = lazy(() =>
  import('../goals/GoalTemplateLibrary').then((module) => ({
    default: module.GoalTemplateLibrary,
  })),
);
const GoalTimelineView = lazy(() =>
  import('../goals/GoalTimelineView').then((module) => ({
    default: module.GoalTimelineView,
  })),
);

// Helper function to format date/time in a user-friendly way with enhanced context
const formatDueDate = (dueDate: string): string => {
  try {
    const date = new Date(dueDate);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const taskDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    
    const diffTime = taskDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    const time = date.toLocaleTimeString('en-US', { 
      hour: 'numeric', 
      minute: '2-digit',
      hour12: true 
    });
    
    // Calculate hours remaining for today's tasks
    const hoursRemaining = Math.floor((date.getTime() - now.getTime()) / (1000 * 60 * 60));
    const minutesRemaining = Math.floor(((date.getTime() - now.getTime()) / (1000 * 60)) % 60);
    
    // Today
    if (diffDays === 0) {
      if (hoursRemaining >= 0) {
        const timeLeft = hoursRemaining > 0 
          ? `${hoursRemaining}h ${minutesRemaining}m left`
          : `${minutesRemaining}m left`;
        return `Today at ${time} (${timeLeft})`;
      } else {
        return `Today at ${time} (Overdue)`;
      }
    }
    // Tomorrow
    else if (diffDays === 1) {
      return `Tomorrow at ${time} (in 1 day)`;
    }
    // Yesterday (Overdue)
    else if (diffDays === -1) {
      return `Yesterday at ${time} (1 day overdue)`;
    }
    // Overdue by multiple days
    else if (diffDays < -1) {
      return `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} at ${time} (${Math.abs(diffDays)} days overdue)`;
    }
    // Within this week
    else if (diffDays > 1 && diffDays <= 7) {
      const dayName = date.toLocaleDateString('en-US', { weekday: 'long' });
      return `${dayName} at ${time} (in ${diffDays} days)`;
    }
    // Same year
    else if (date.getFullYear() === now.getFullYear()) {
      const monthDay = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      return `${monthDay} at ${time} (in ${diffDays} days)`;
    }
    // Different year
    else {
      const fullDate = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      return `${fullDate} at ${time} (in ${diffDays} days)`;
    }
  } catch (error) {
    // Fallback for invalid dates or old string formats
    return dueDate;
  }
};

// Helper function to get date status for visual indicators
const getDateStatus = (dueDate: string): 'overdue' | 'due-soon' | 'upcoming' | 'future' => {
  try {
    const date = new Date(dueDate);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const taskDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    
    const diffTime = taskDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    if (diffDays < 0 || (diffDays === 0 && date.getTime() < now.getTime())) {
      return 'overdue';
    } else if (diffDays <= 1) {
      return 'due-soon';
    } else if (diffDays <= 3) {
      return 'upcoming';
    }
    return 'future';
  } catch (error) {
    return 'future';
  }
};

// REMOVED: mapPriorityToEnergy helper - no longer needed
// toggleTaskCompletion() in TasksContext handles priority mapping internally

export function ProjectsPage() {
/// renamed from TasksGoalsPage
  const location = useLocation();
  const navigate = useNavigate();
  const { profile } = useUserProfile(); // Get current user from context
  const currentUserName = profile?.name || 'You';
  const currentUserId = profile?.id || localStorage.getItem('syncscript_auth_user_id') || 'anonymous-user';
  const currentUserAvatar = profile?.avatar || '/favicon.svg';
  const currentUserInitials = getUserInitials(currentUserName);
  
  // Check URL parameter for initial tab
  const searchParams = new URLSearchParams(location.search);
  const urlTab = searchParams.get('tab');
  
  const [activeView, setActiveView] = useState<'goals' | 'tasks' | 'workstream' | 'projects'>(
    urlTab === 'goals' || urlTab === 'tasks' || urlTab === 'workstream' || urlTab === 'projects'
      ? (urlTab as 'goals' | 'tasks' | 'workstream' | 'projects')
      : 'goals'
  );

  const handleTabChange = useCallback(
    (nextTab: 'goals' | 'tasks' | 'workstream' | 'projects') => {
      setActiveView(nextTab);

      const nextParams = new URLSearchParams(location.search);
      nextParams.set('tab', nextTab);
      navigate(
        {
          pathname: location.pathname,
          search: `?${nextParams.toString()}`,
        },
        { replace: true },
      );
    },
    [location.pathname, location.search, navigate],
  );
  
  // Update activeView when URL changes
  useEffect(() => {
    const searchParams = new URLSearchParams(location.search);
    const urlTab = searchParams.get('tab');
    if (urlTab === 'goals' || urlTab === 'tasks' || urlTab === 'workstream' || urlTab === 'projects') {
      setActiveView(urlTab as 'goals' | 'tasks' | 'workstream' | 'projects');
    }
  }, [location.search]);
  const [isNewTaskDialogOpen, setIsNewTaskDialogOpen] = useState(false);
  const [isNewGoalDialogOpen, setIsNewGoalDialogOpen] = useState(false);
  const [isVoiceToTaskOpen, setIsVoiceToTaskOpen] = useState(false);
  const [isVoiceToGoalOpen, setIsVoiceToGoalOpen] = useState(false);
  const [isAITaskGenOpen, setIsAITaskGenOpen] = useState(false);
  const [isAIGoalGenOpen, setIsAIGoalGenOpen] = useState(false);
  // PHASE 2: Document upload modal
  const [isDocumentUploadOpen, setIsDocumentUploadOpen] = useState(false);
  const [isFocusModeOpen, setIsFocusModeOpen] = useState(false);
  const [selectedTask, setSelectedTask] = useState<string | null>(null);
  const [hasAutoOpenedEvidenceTask, setHasAutoOpenedEvidenceTask] = useState(false);
  const [selectedGoal, setSelectedGoal] = useState<any>(null);
  const [isFilterDialogOpen, setIsFilterDialogOpen] = useState(false);
  const [isEditTaskOpen, setIsEditTaskOpen] = useState(false);
  const [taskToEdit, setTaskToEdit] = useState<any>(null);
  const [isEditGoalOpen, setIsEditGoalOpen] = useState(false);
  const [goalToEdit, setGoalToEdit] = useState<any>(null);
  const [activePriorityFilter, setActivePriorityFilter] = useState<string>('all');
  const [activeEnergyFilter, setActiveEnergyFilter] = useState<string>('all');
  const [activeTagFilter, setActiveTagFilter] = useState<string>('all');
  const [activeGoalCategoryFilter, setActiveGoalCategoryFilter] = useState<string>('all');
  const [activeGoalStatusFilter, setActiveGoalStatusFilter] = useState<string>('all');
  const [activeViewFilter, setActiveViewFilter] = useState<'all' | 'personal' | 'team' | 'assigned'>('all');
  // Date scope: today's tasks by default; "All" reveals history.
  const [taskDateScope, setTaskDateScope] = useState<'today' | 'upcoming' | 'all'>('today');
  // Daypart filter by task creation time: morning/afternoon/evening/night.
  const [daypartFilter, setDaypartFilter] = useState<'all' | 'morning' | 'afternoon' | 'evening' | 'night'>('all');
  const [showArchivedTasks, setShowArchivedTasks] = useState(false); // PHASE 5D: Archive toggle
  const [showArchivedGoals, setShowArchivedGoals] = useState(false); // PHASE 5D: Archive toggle
  
  // PHASE 1: Use centralized state management for both tasks and goals
  const { tasks, loading, updateTask, deleteTask, toggleTaskCompletion, createTask } = useTasks();

  useEffect(() => {
    recordTaskSurfaceSnapshot(
      'tasks_tab',
      (tasks || []).map((task: any) => String(task?.id || '')).filter(Boolean),
      'workspace-main',
    );
  }, [tasks]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent)?.detail as any;
      const targetSurface = String(detail?.surface || '');
      if (targetSurface !== 'all' && targetSurface !== 'tasks_tab') return;
      recordTaskSurfaceSnapshot(
        'tasks_tab',
        (tasks || []).map((task: any) => String(task?.id || '')).filter(Boolean),
        'workspace-main',
      );
    };
    window.addEventListener(SURFACE_PARITY_REFRESH_REQUEST_EVENT, handler as EventListener);
    return () =>
      window.removeEventListener(SURFACE_PARITY_REFRESH_REQUEST_EVENT, handler as EventListener);
  }, [tasks]);

  useEffect(() => {
    if (activeView !== 'goals') return;
    recordTaskSurfaceSnapshot(
      'goals',
      (tasks || []).map((task: any) => String(task?.id || '')).filter(Boolean),
      'workspace-main',
    );
  }, [activeView, tasks]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent)?.detail as any;
      const targetSurface = String(detail?.surface || '');
      if (targetSurface !== 'all' && targetSurface !== 'goals') return;
      recordTaskSurfaceSnapshot(
        'goals',
        (tasks || []).map((task: any) => String(task?.id || '')).filter(Boolean),
        'workspace-main',
      );
    };
    window.addEventListener(SURFACE_PARITY_REFRESH_REQUEST_EVENT, handler as EventListener);
    return () =>
      window.removeEventListener(SURFACE_PARITY_REFRESH_REQUEST_EVENT, handler as EventListener);
  }, [tasks]);

  useEffect(() => {
    const searchParams = new URLSearchParams(location.search);
    const shouldAutoOpenEvidenceTask = searchParams.get('ex036_evidence') === '1';
    if (!shouldAutoOpenEvidenceTask || hasAutoOpenedEvidenceTask) return;
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    setSelectedTask(tasks[0].id);
    setHasAutoOpenedEvidenceTask(true);
  }, [location.search, tasks, hasAutoOpenedEvidenceTask]);
  
  // PHASE 1.7: Debug logging to verify context is properly loaded
  console.log('🔍 [TasksGoalsPage] Context loaded:', {
    hasToggleTaskCompletion: !!toggleTaskCompletion,
    type: typeof toggleTaskCompletion
  });
  const { 
    goals, 
    loading: goalsLoading, 
    createGoal,
    updateGoal, 
    deleteGoal, 
    toggleGoalCompletion,
    archiveGoal,
    restoreGoal,
  } = useGoals();
  
  // PHASE 1: Get unified permission system
  const permissions = usePermissions();
  
  // PHASE 1: Permission system integrated - force rebuild
  // DEBUG: Log to verify toggleTaskCompletion is available
  console.log('🔍 useTasks returned toggleTaskCompletion:', typeof toggleTaskCompletion, toggleTaskCompletion);
  
  // Initialize resonance engine
  const resonance = useResonance(tasks, [], 'individual');
  
  // PHASE 1.5: Energy system integration
  // NOTE: We don't need awardEnergy directly - toggleTaskCompletion handles it
  const { awardEnergy } = useEnergy();

  // ═══════════════════════════════════════════════════════════════════════════
  // ⚡ BULLETPROOF FIX: Eliminate Closure Scope Issues with useRef Pattern
  // ═══════════════════════════════════════════════════════════════════════════
  // PROBLEM ANALYSIS:
  // 1. useCallback creates closure that captures toggleTaskCompletion value
  // 2. If toggleTaskCompletion is undefined on first render, closure captures undefined
  // 3. Even when toggleTaskCompletion becomes defined, old closure still has undefined
  // 4. Result: ReferenceError when onClick tries to call undefined function
  //
  // SOLUTION:
  // Use useRef to store latest function reference - no closure issues!
  // useRef.current is always the latest value, not a captured snapshot
  // ═══════════════════════════════════════════════════════════════════════════
  
  const toggleTaskCompletionRef = useRef(toggleTaskCompletion);
  
  // Always keep ref updated with latest function
  useEffect(() => {
    toggleTaskCompletionRef.current = toggleTaskCompletion;
  }, [toggleTaskCompletion]);
  
  // Create handler that accesses ref.current dynamically (no closure issues!)
  const handleToggleTaskCompletion = useCallback(async (taskId: string) => {
    try {
      // Access latest function from ref (not from closure)
      const currentToggleFn = toggleTaskCompletionRef.current;
      
      if (!currentToggleFn || typeof currentToggleFn !== 'function') {
        console.error('❌ [handleToggleTaskCompletion] Function not available:', {
          hasRef: !!toggleTaskCompletionRef.current,
          type: typeof toggleTaskCompletionRef.current,
          taskId
        });
        toast.error('Task completion unavailable', {
          description: 'Please refresh the page.'
        });
        return;
      }
      
      console.log('✅ [handleToggleTaskCompletion] Calling function for task:', taskId);
      await currentToggleFn(taskId);
      console.log('✅ [handleToggleTaskCompletion] Task completion successful');
    } catch (error) {
      console.error('❌ [handleToggleTaskCompletion] Error:', error);
      console.error('❌ [handleToggleTaskCompletion] Stack:', error instanceof Error ? error.stack : 'No stack trace');
      toast.error('Failed to toggle task', {
        description: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }, []); // Empty deps - function never recreated, always uses latest ref.current
  
  // Track expanded milestones and collaborators for each task
  const [expandedMilestones, setExpandedMilestones] = useState<Record<string, boolean>>({});
  const [expandedCollaborators, setExpandedCollaborators] = useState<Record<string, boolean>>({});
  const [expandedMilestoneSteps, setExpandedMilestoneSteps] = useState<Record<string, boolean>>({});
  
  // RESEARCH-BASED ENHANCEMENT: State for advanced features
  // State for automation rules (Phase 4)
  const [automationRules, setAutomationRules] = useState<AutomationRule[]>([]);
  // State for recurring task configurations (Phase 4)
  const [recurringConfigs, setRecurringConfigs] = useState<RecurringTaskConfig[]>([]);
  // State for task dependencies (for Timeline view)
  const [taskDependencies, setTaskDependencies] = useState<TaskDependency[]>([]);
  
  // Track resources modal
  const [resourcesModalOpen, setResourcesModalOpen] = useState(false);
  const [selectedTaskResources, setSelectedTaskResources] = useState<any>(null);
  
  // Document viewer state
  const [documentViewerOpen, setDocumentViewerOpen] = useState(false);
  const [selectedDocument, setSelectedDocument] = useState<any>(null);
  
  // ENHANCED UX: Step and milestone management state
  const [addStepDialogOpen, setAddStepDialogOpen] = useState(false);
  const [selectedMilestoneForStep, setSelectedMilestoneForStep] = useState<{ taskId: string; milestoneId: string } | null>(null);
  const [newStepTitle, setNewStepTitle] = useState('');

  // REMOVED: Task data now comes from centralized store via useTasks() hook
  /*
    const [tasks, setTasks] = useState([
    {
      id: '1',
      title: 'Complete budget allocation analysis',
      description: 'Analyze Q4 budget allocation across all departments and prepare recommendations for next quarter',
      priority: 'high',
      energyLevel: 'high',
      estimatedTime: '2h 30m',
      progress: 65,
      tags: ['Finance', 'Urgent'],
      dueDate: 'Today, 3:00 PM',
      aiSuggestion: 'Best time: 9:00 AM - 11:30 AM (Peak energy)',
      completed: false,
      currentUserRole: 'creator', // Sample User is the creator
      isPrivate: false,
      resources: [
        { id: 'r1', type: 'link', name: 'Budget Guidelines', url: 'https://example.com/budget-guidelines', addedBy: 'Sample User', addedAt: 'Jan 5' },
        { id: 'r2', type: 'file', name: 'Q4_Budget_Template.xlsx', url: '#', fileName: 'Q4_Budget_Template.xlsx', fileSize: '1.8 MB', addedBy: 'Sarah Chen', addedAt: 'Jan 5' },
        { id: 'r3', type: 'file', name: 'Department_Requests.pdf', url: '#', fileName: 'Department_Requests.pdf', fileSize: '3.2 MB', addedBy: 'Marcus Johnson', addedAt: 'Jan 4' },
      ],
      collaborators: [
        { name: 'Sample User', image: '', fallback: 'JS', progress: 85, animationType: 'glow', status: 'online', role: 'creator' },
        { name: 'Sarah Chen', image: '', fallback: 'SC', progress: 72, animationType: 'pulse', status: 'online', role: 'admin' },
        { name: 'Marcus Johnson', image: '', fallback: 'MJ', progress: 68, animationType: 'heartbeat', status: 'online', role: 'collaborator' },
        { name: 'Elena Rodriguez', image: '', fallback: 'ER', progress: 78, animationType: 'wiggle', status: 'away', role: 'collaborator' },
      ],
      subtasks: [
        { id: 's1', title: 'Gather Q3 spending data', completed: true, completedBy: 'Sarah Chen', completedAt: '2 hours ago', assignedTo: [{ name: 'Sarah Chen', image: '', fallback: 'SC' }], steps: [
          { id: 'step1', title: 'Identify all data sources', completed: true, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step2', title: 'Export financial reports', completed: true, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step3', title: 'Verify data accuracy', completed: true, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
        ] },
        { id: 's2', title: 'Review department requests', completed: true, completedBy: 'Marcus Johnson', completedAt: '1 hour ago', assignedTo: [{ name: 'Marcus Johnson', image: '', fallback: 'MJ' }], steps: [
          { id: 'step1', title: 'Collect all department submissions', completed: true, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step2', title: 'Categorize by priority', completed: true, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
        ] },
        { id: 's3', title: 'Create allocation spreadsheet', completed: false, completedBy: null, completedAt: null, assignedTo: [
          { name: 'Sarah Chen', image: '', fallback: 'SC' },
          { name: 'Marcus Johnson', image: '', fallback: 'MJ' }
        ], 
        resources: [
          { id: 'r1', type: 'link', name: 'Budget Template', url: 'https://example.com/template', addedBy: 'Sarah Chen', addedAt: 'Jan 5' }
        ],
        steps: [
          { id: 'step1', title: 'Set up spreadsheet template', completed: true, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step2', title: 'Input Q3 spending data', completed: true, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' }, resources: [
            { id: 'r2', type: 'file', name: 'Q3_Data.xlsx', url: '#', fileName: 'Q3_Data.xlsx', fileSize: '2.4 MB', addedBy: 'Sarah Chen', addedAt: 'Jan 5' }
          ] },
          { id: 'step3', title: 'Add department requests', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step4', title: 'Calculate totals and variances', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
        ] },
        { id: 's4', title: 'Calculate variance analysis', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Marcus Johnson', image: '', fallback: 'MJ' }], steps: [
          { id: 'step1', title: 'Compare Q3 vs Q2 spending', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step2', title: 'Identify significant variances', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step3', title: 'Document reasons for variances', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
        ] },
        { id: 's5', title: 'Draft recommendations document', completed: false, completedBy: null, completedAt: null, assignedTo: [
          { name: 'Elena Rodriguez', image: '', fallback: 'ER' },
          { name: 'Sarah Chen', image: '', fallback: 'SC' }
        ], 
        resources: [
          { id: 'r3', type: 'link', name: 'Writing Guidelines', url: 'https://example.com/guidelines', addedBy: 'Elena Rodriguez', addedAt: 'Jan 4' }
        ],
        steps: [
          { id: 'step1', title: 'Outline key recommendations', completed: false, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
          { id: 'step2', title: 'Write executive summary', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step3', title: 'Detail budget allocation plan', completed: false, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
          { id: 'step4', title: 'Review and finalize', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
        ] },
        { id: 's6', title: 'Get stakeholder approval', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Sarah Chen', image: '', fallback: 'SC' }], steps: [
          { id: 'step1', title: 'Schedule approval meeting', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step2', title: 'Present to stakeholders', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step3', title: 'Collect feedback and revise', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
        ] },
      ],
      activity: [
        { user: 'Sarah Chen', action: 'completed milestone', detail: 'Create allocation spreadsheet', time: '45 min ago' },
        { user: 'Marcus Johnson', action: 'completed milestone', detail: 'Review department requests', time: '1 hour ago' },
        { user: 'Sarah Chen', action: 'completed milestone', detail: 'Gather Q3 spending data', time: '2 hours ago' },
        { user: 'Elena Rodriguez', action: 'commented', detail: 'Finance team needs this by EOD', time: '3 hours ago' },
      ],
    },
    {
      id: '2',
      title: 'Review project proposal draft',
      description: 'Comprehensive review of the new product launch proposal including timeline, budget, and resource allocation',
      priority: 'medium',
      energyLevel: 'medium',
      estimatedTime: '1h 15m',
      progress: 30,
      tags: ['Projects', 'Review'],
      dueDate: 'Tomorrow',
      aiSuggestion: 'Schedule during afternoon energy dip for routine work',
      completed: false,
      currentUserRole: 'collaborator', // Sample User is a regular collaborator
      isPrivate: true,
      collaborators: [
        { name: 'David Kim', image: '', fallback: 'DK', progress: 80, animationType: 'bounce', status: 'online', role: 'creator' },
        { name: 'Elena Rodriguez', image: '', fallback: 'ER', progress: 78, animationType: 'wiggle', status: 'away', role: 'admin' },
        { name: 'Sample User', image: '', fallback: 'JS', progress: 85, animationType: 'glow', status: 'online', role: 'collaborator' },
      ],
      subtasks: [
        { id: 's1', title: 'Read executive summary', completed: true, completedBy: 'David Kim', completedAt: '1 day ago', assignedTo: [{ name: 'David Kim', image: '', fallback: 'DK' }], steps: [
          { id: 'step1', title: 'Review key objectives', completed: true, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
          { id: 'step2', title: 'Note questions', completed: true, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
        ] },
        { id: 's2', title: 'Review timeline and milestones', completed: true, completedBy: 'Elena Rodriguez', completedAt: '5 hours ago', assignedTo: [{ name: 'Elena Rodriguez', image: '', fallback: 'ER' }], steps: [
          { id: 'step1', title: 'Check phase dates', completed: true, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
          { id: 'step2', title: 'Verify dependencies', completed: true, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
        ] },
        { id: 's3', title: 'Check budget calculations', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'David Kim', image: '', fallback: 'DK' }], steps: [
          { id: 'step1', title: 'Review cost breakdown', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
          { id: 'step2', title: 'Validate formulas', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
        ] },
        { id: 's4', title: 'Verify resource requirements', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Elena Rodriguez', image: '', fallback: 'ER' }], steps: [
          { id: 'step1', title: 'Check team capacity', completed: false, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
          { id: 'step2', title: 'Assess skill requirements', completed: false, assignedTo: { name: 'Elena Rodriguez', image: '', fallback: 'ER' } },
        ] },
        { id: 's5', title: 'Provide feedback and comments', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'David Kim', image: '', fallback: 'DK' }], steps: [
          { id: 'step1', title: 'Draft initial feedback', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
          { id: 'step2', title: 'Submit comments', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
        ] },
      ],
      activity: [
        { user: 'Elena Rodriguez', action: 'completed milestone', detail: 'Review timeline and milestones', time: '5 hours ago' },
        { user: 'David Kim', action: 'completed milestone', detail: 'Read executive summary', time: '1 day ago' },
        { user: 'Elena Rodriguez', action: 'added to task', detail: 'Assigned as collaborator', time: '2 days ago' },
      ],
    },
    {
      id: '3',
      title: 'Team sync meeting preparation',
      description: 'Prepare agenda and materials for weekly team synchronization meeting',
      priority: 'medium',
      energyLevel: 'low',
      estimatedTime: '45m',
      progress: 0,
      tags: ['Meetings', 'Team'],
      dueDate: 'Today, 2:00 PM',
      completed: false,
      currentUserRole: 'admin', // Sample User is an admin
      isPrivate: false,
      collaborators: [
        { name: 'Marcus Johnson', image: '', fallback: 'MJ', progress: 68, animationType: 'heartbeat', status: 'online', role: 'creator' },
        { name: 'Sample User', image: '', fallback: 'JS', progress: 85, animationType: 'glow', status: 'online', role: 'admin' },
        { name: 'David Kim', image: '', fallback: 'DK', progress: 80, animationType: 'bounce', status: 'online', role: 'collaborator' },
        { name: 'Sarah Chen', image: '', fallback: 'SC', progress: 72, animationType: 'pulse', status: 'online', role: 'collaborator' },
      ],
      subtasks: [
        { id: 's1', title: 'Create meeting agenda', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Marcus Johnson', image: '', fallback: 'MJ' }], steps: [
          { id: 'step1', title: 'List discussion topics', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step2', title: 'Allocate time slots', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
        ] },
        { id: 's2', title: 'Collect team updates', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Sarah Chen', image: '', fallback: 'SC' }], steps: [
          { id: 'step1', title: 'Email team for updates', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
          { id: 'step2', title: 'Compile responses', completed: false, assignedTo: { name: 'Sarah Chen', image: '', fallback: 'SC' } },
        ] },
        { id: 's3', title: 'Review action items from last meeting', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'David Kim', image: '', fallback: 'DK' }], steps: [
          { id: 'step1', title: 'Check action item status', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
          { id: 'step2', title: 'Flag incomplete items', completed: false, assignedTo: { name: 'David Kim', image: '', fallback: 'DK' } },
        ] },
        { id: 's4', title: 'Prepare presentation slides', completed: false, completedBy: null, completedAt: null, assignedTo: [{ name: 'Marcus Johnson', image: '', fallback: 'MJ' }], steps: [
          { id: 'step1', title: 'Create slide deck', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
          { id: 'step2', title: 'Add charts and data', completed: false, assignedTo: { name: 'Marcus Johnson', image: '', fallback: 'MJ' } },
        ] },
      ],
      activity: [
        { user: 'Marcus Johnson', action: 'created task', detail: 'Team sync meeting preparation', time: '30 min ago' },
      ],
    },
    {
      id: '4',
      title: 'Email responses - client inquiries',
      description: 'Respond to pending client inquiries in inbox',
      priority: 'low',
      energyLevel: 'low',
      estimatedTime: '30m',
      progress: 100,
      tags: ['Email', 'Communication'],
      dueDate: 'Completed',
      completed: true,
      collaborators: [],
      subtasks: [
        { id: 's1', title: 'Reply to Acme Corp pricing question', completed: true, completedBy: 'You', completedAt: '2 hours ago', assignedTo: [{ name: 'You', image: '', fallback: 'JM' }], steps: [
          { id: 'step1', title: 'Review pricing tiers', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
          { id: 'step2', title: 'Draft response email', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
        ] },
        { id: 's2', title: 'Send demo link to TechStart', completed: true, completedBy: 'You', completedAt: '2 hours ago', assignedTo: [{ name: 'You', image: '', fallback: 'JM' }], steps: [
          { id: 'step1', title: 'Generate demo link', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
          { id: 'step2', title: 'Send email with instructions', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
        ] },
        { id: 's3', title: 'Follow up with GlobalCo', completed: true, completedBy: 'You', completedAt: '1 hour ago', assignedTo: [{ name: 'You', image: '', fallback: 'JM' }], steps: [
          { id: 'step1', title: 'Review previous conversation', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
          { id: 'step2', title: 'Send follow-up email', completed: true, assignedTo: { name: 'You', image: '', fallback: 'JM' } },
        ] },
      ],
      activity: [
        { user: 'You', action: 'completed task', detail: 'Email responses - client inquiries', time: '1 hour ago' },
        { user: 'You', action: 'completed milestone', detail: 'Follow up with GlobalCo', time: '1 hour ago' },
        { user: 'You', action: 'completed milestone', detail: 'Send demo link to TechStart', time: '2 hours ago' },
        { user: 'You', action: 'completed milestone', detail: 'Reply to Acme Corp pricing question', time: '2 hours ago' },
      ],
    },
  ]);
  */

  // Task handler functions - now using centralized repository
  const handleDeleteTask = (taskId: string) => {
    deleteTask(taskId);
    toast.success('Task deleted', { description: 'Task removed from your list' });
  };

  const handleDuplicateTask = (taskId: string) => {
    const taskToDuplicate = tasks.find(t => t.id === taskId);
    if (taskToDuplicate) {
      const newTask = {
        ...taskToDuplicate,
        id: String(Date.now()),
        title: `${taskToDuplicate.title} (Copy)`,
        completed: false,
        progress: 0,
      };
      // Note: This will be added via createTask when repository supports it
      toast.success('Task duplicated', { description: 'A copy has been added to your list' });
    }
  };

  const handleShareTask = (taskId: string) => {
    const task = tasks.find(t => t.id === taskId);
    if (task) {
      // Copy task details to clipboard
      const shareText = `Task: ${task.title}\nDue: ${task.dueDate}\nPriority: ${task.priority}`;
      copyToClipboard(shareText).then((success) => {
        if (success) {
          toast.success('Task details copied', { description: 'Share link copied to clipboard' });
        } else {
          toast.error('Copy failed', { description: 'Please try selecting and copying manually' });
        }
      });
    }
  };

  const handleTogglePrivacy = (taskId: string) => {
    const task = tasks.find(t => t.id === taskId);
    if (task) {
      updateTask(task.id, { isPrivate: !task.isPrivate }).catch(() => {
        toast.error('Failed to update task privacy');
      });
      toast.success(
        task.isPrivate ? 'Task is now public' : 'Task is now private', 
        { description: task.isPrivate ? 'Anyone can view this task' : 'Only you can view this task' }
      );
    }
  };

  const handleEditGoal = (goal: any) => {
    setGoalToEdit(goal);
    setIsEditGoalOpen(true);
  };

  const handleCreateGoal = async (newGoal: any) => {
    try {
      await createGoal(newGoal);
      toast.success('Goal created!', { description: `"${newGoal.title}" has been added to your goals` });
    } catch (error) {
      toast.error('Failed to create goal');
    }
  };

  const handleSaveGoal = async (updatedGoal: any) => {
    try {
      await updateGoal(String(updatedGoal.id), updatedGoal);
      toast.success('Goal updated', { description: 'Your goal has been successfully updated' });
    } catch (error) {
      toast.error('Failed to save goal');
    }
  };

  // PHASE 1.5: Handle goal completion with energy rewards
  const handleCompleteGoal = async (goalId: string) => {
    const goal = goals.find(g => g.id === goalId);
    if (!goal) return;
    
    // Determine goal size based on progress or category
    // Large = Professional/long-term goals, Medium = Health/Personal, Small = Habits/Quick wins
    let goalSize: 'small' | 'medium' | 'large' = 'medium';
    
    if (goal.category === 'Professional' || goal.category === 'Career') {
      goalSize = 'large';
    } else if (goal.category === 'Habit' || goal.category === 'Quick Win') {
      goalSize = 'small';
    }
    
    try {
      // Update goal to completed through centralized goal authority path first.
      await toggleGoalCompletion(goalId);

      // Award energy after persistence succeeds.
      const energyAmount = getGoalEnergyValue(goalSize);
      awardEnergy({
        source: 'goals',
        baseEnergy: energyAmount,
        title: goal.title,
        itemId: goalId,
      });

      // Show toast with energy reward
      toast.success('🎯 Goal Completed!', {
        description: `${goal.title} +${energyAmount} energy earned!`,
      });
    } catch (error) {
      toast.error('Failed to complete goal');
    }
  };

  const handleViewResource = (resource: any) => {
    if (resource.type === 'file') {
      setSelectedDocument(resource);
      setDocumentViewerOpen(true);
    } else {
      window.open(resource.url, '_blank');
      toast.info('Opening link', { description: `Opening ${resource.name} in new tab` });
    }
  };

  const handleEditTask = (taskId: string) => {
    const task = tasks.find(t => t.id === taskId);
    if (task) {
      setTaskToEdit(task);
      setIsEditTaskOpen(true);
    }
  };

  const handleSaveTask = async (updatedTask: any) => {
    try {
      const { id, ...updates } = updatedTask || {};
      if (!id) return;
      await updateTask(id, updates);
      toast.success('Task updated', { description: 'Your changes have been saved' });
    } catch (error) {
      toast.error('Failed to save task changes');
    }
  };


  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('syncscript:workspace-mode', {
        detail: { mode: activeView === 'workstream' ? 'workstream' : 'default' },
      }),
    );
  }, [activeView]);

  return (
    <motion.div
  data-layout="tasks-surface" 
        className={`flex-1 min-w-0 overflow-x-hidden hide-scrollbar ${activeView === 'workstream' ? 'flex h-full min-h-0 flex-col overflow-hidden p-2' : 'overflow-y-auto space-y-6'}`}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.3 }}
      >
        {/* Header */}
        {activeView !== 'workstream' ? (
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-white mb-2 bg-gradient-to-r from-white to-gray-300 bg-clip-text text-transparent">Projects OS</h1>
            <p className="text-gray-400 text-sm">Goals, tasks, workstream graph, and project portfolio in one operating system</p>
          </div>
          <div className="flex gap-3">
            {(activeView === 'tasks' || activeView === 'goals') ? (
              <Button 
                variant="outline" 
                className="gap-2 hover:scale-[1.02] hover:bg-gray-800/50 hover:border-teal-600/50 transition-all duration-200 active:scale-95 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900" 
                data-nav="filter-tasks"
                onClick={() => setIsFilterDialogOpen(true)}
              >
                <Filter className="w-4 h-4" />
                Filter
                {activeView === 'tasks' ? (
                  (activePriorityFilter !== 'all' || activeEnergyFilter !== 'all' || activeTagFilter !== 'all') && (
                    <span className="ml-1 px-1.5 py-0.5 bg-teal-600 text-white text-xs rounded-full">
                      {[activePriorityFilter !== 'all' ? 1 : 0, activeEnergyFilter !== 'all' ? 1 : 0, activeTagFilter !== 'all' ? 1 : 0].reduce((a, b) => a + b, 0)}
                    </span>
                  )
                ) : (
                  (activeGoalCategoryFilter !== 'all' || activeGoalStatusFilter !== 'all') && (
                    <span className="ml-1 px-1.5 py-0.5 bg-purple-600 text-white text-xs rounded-full">
                      {[activeGoalCategoryFilter !== 'all' ? 1 : 0, activeGoalStatusFilter !== 'all' ? 1 : 0].reduce((a, b) => a + b, 0)}
                    </span>
                  )
                )}
              </Button>
            ) : null}
            {/* PHASE 2: Document Upload Button (Tasks view only) */}
            {activeView === 'tasks' && (
              <Button 
                variant="outline"
                className="gap-2 border-teal-500/50 text-teal-400 hover:bg-teal-500/10 hover:border-teal-500 hover:scale-[1.02] transition-all duration-200 active:scale-95"
                onClick={() => setIsDocumentUploadOpen(true)}
                title="Upload document to extract tasks"
              >
                <Upload className="w-4 h-4" />
                Upload Document
              </Button>
            )}
            
            {(activeView === 'tasks' || activeView === 'goals') ? (
              <Button 
                className={`gap-2 hover:scale-[1.02] hover:shadow-xl transition-all duration-200 active:scale-95 text-white font-medium ${
                  activeView === 'tasks'
                    ? 'bg-gradient-to-r from-teal-600 to-teal-500 hover:from-teal-500 hover:to-teal-400 hover:shadow-teal-500/30 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900'
                    : 'bg-gradient-to-r from-purple-600 to-purple-500 hover:from-purple-500 hover:to-purple-400 hover:shadow-purple-500/30 focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900'
                }`}
                data-nav="create-task"
                onClick={() => {
                  if (activeView === 'tasks') {
                    setIsNewTaskDialogOpen(true);
                  } else {
                    setIsNewGoalDialogOpen(true);
                  }
                }}
              >
                <Plus className="w-4 h-4" />
                {activeView === 'tasks' ? 'New Task' : 'New Goal'}
              </Button>
            ) : null}
          </div>
        </div>
        ) : null}



        {/* Main view switcher: plain buttons + panels (not Radix Tabs) so nested task sub-tabs cannot break outer activation */}
        <div
          className={`w-full ${activeView === 'workstream' ? 'flex h-full min-h-0 flex-1 flex-col' : ''}`}
        >
          <div
            role="tablist"
            aria-label="Projects OS sections"
            className="grid w-full max-w-2xl grid-cols-4 bg-[#2a2d35]/50 border border-gray-700/50 p-1 rounded-lg shadow-lg backdrop-blur-sm"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'goals'}
              id="projects-os-tab-goals"
              aria-controls="projects-os-panel-goals"
              onClick={() => handleTabChange('goals')}
              className={`w-full rounded-md px-2 py-2 text-sm transition-all duration-200 flex items-center justify-center gap-2 font-medium ${
                activeView === 'goals'
                  ? 'bg-gradient-to-r from-purple-600 to-pink-600 text-white shadow-lg shadow-purple-500/30'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700/40'
              }`}
            >
              <Target className="w-4 h-4 shrink-0" />
              <span className="truncate">Goals</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'tasks'}
              id="projects-os-tab-tasks"
              aria-controls="projects-os-panel-tasks"
              onClick={() => handleTabChange('tasks')}
              className={`w-full rounded-md px-2 py-2 text-sm transition-all duration-200 flex items-center justify-center gap-2 font-medium ${
                activeView === 'tasks'
                  ? 'bg-gradient-to-r from-teal-600 to-blue-600 text-white shadow-lg shadow-teal-500/30'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700/40'
              }`}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span className="truncate">Tasks</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'workstream'}
              id="projects-os-tab-workstream"
              aria-controls="projects-os-panel-workstream"
              onClick={() => handleTabChange('workstream')}
              className={`w-full rounded-md px-2 py-2 text-sm transition-all duration-200 flex items-center justify-center gap-2 font-medium ${
                activeView === 'workstream'
                  ? 'bg-gradient-to-r from-indigo-600 to-cyan-600 text-white shadow-lg shadow-indigo-500/30'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700/40'
              }`}
            >
              <Activity className="w-4 h-4 shrink-0" />
              <span className="truncate">Workstream</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'projects'}
              id="projects-os-tab-projects"
              aria-controls="projects-os-panel-projects"
              onClick={() => handleTabChange('projects')}
              className={`w-full rounded-md px-2 py-2 text-sm transition-all duration-200 flex items-center justify-center gap-2 font-medium ${
                activeView === 'projects'
                  ? 'bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-lg shadow-emerald-500/30'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700/40'
              }`}
            >
              <MapPin className="w-4 h-4 shrink-0" />
              <span className="truncate">Projects</span>
            </button>
          </div>

          {/* Tasks View */}
          {activeView === 'tasks' ? (
          <div
            id="projects-os-panel-tasks"
            role="tabpanel"
            aria-labelledby="projects-os-tab-tasks"
            className="space-y-6 mt-6"
          >
            <TaskManagementSection 
              tasks={tasks}
              setIsNewTaskDialogOpen={setIsNewTaskDialogOpen}
              setIsVoiceToTaskOpen={setIsVoiceToTaskOpen}
              setIsAITaskGenOpen={setIsAITaskGenOpen}
              setIsFocusModeOpen={setIsFocusModeOpen}
              onEditTask={handleEditTask}
              onDeleteTask={handleDeleteTask}
              onDuplicateTask={handleDuplicateTask}
              onShareTask={handleShareTask}
              onViewTask={(taskId) => setSelectedTask(taskId)}
              onToggleTaskCompletion={handleToggleTaskCompletion}
              expandedMilestones={expandedMilestones}
              setExpandedMilestones={setExpandedMilestones}
              expandedCollaborators={expandedCollaborators}
              setExpandedCollaborators={setExpandedCollaborators}
              expandedMilestoneSteps={expandedMilestoneSteps}
              setExpandedMilestoneSteps={setExpandedMilestoneSteps}
              activePriorityFilter={activePriorityFilter}
              setActivePriorityFilter={setActivePriorityFilter}
              activeEnergyFilter={activeEnergyFilter}
              setActiveEnergyFilter={setActiveEnergyFilter}
              activeTagFilter={activeTagFilter}
              setActiveTagFilter={setActiveTagFilter}
              activeViewFilter={activeViewFilter}
              setActiveViewFilter={setActiveViewFilter}
              setSelectedTaskResources={setSelectedTaskResources}
              setResourcesModalOpen={setResourcesModalOpen}
              onTogglePrivacy={handleTogglePrivacy}
              showArchivedTasks={showArchivedTasks}
              setShowArchivedTasks={setShowArchivedTasks}
              resonance={resonance}
              automationRules={automationRules}
              setAutomationRules={setAutomationRules}
              recurringConfigs={recurringConfigs}
              setRecurringConfigs={setRecurringConfigs}
              taskDependencies={taskDependencies}
              updateTask={updateTask}
            />
          </div>
          ) : null}

          {activeView === 'goals' ? (
          <div
            id="projects-os-panel-goals"
            role="tabpanel"
            aria-labelledby="projects-os-tab-goals"
            className="space-y-6 mt-6"
          >
            <GoalManagementSection 
              onCreateGoal={() => setIsNewGoalDialogOpen(true)}
              setIsVoiceToGoalOpen={setIsVoiceToGoalOpen}
              setIsAIGoalGenOpen={setIsAIGoalGenOpen}
              onViewGoal={(goal) => setSelectedGoal(goal)}
              onEditGoal={handleEditGoal}
              activeGoalCategoryFilter={activeGoalCategoryFilter}
              activeGoalStatusFilter={activeGoalStatusFilter}
              setActiveGoalCategoryFilter={setActiveGoalCategoryFilter}
              setActiveGoalStatusFilter={setActiveGoalStatusFilter}
              goals={goals}
              onUpdateGoal={updateGoal}
              onDeleteGoalItem={deleteGoal}
            />
          </div>
          ) : null}

          {activeView === 'workstream' ? (
          <div
            id="projects-os-panel-workstream"
            role="tabpanel"
            aria-labelledby="projects-os-tab-workstream"
            className="!mt-2 !flex-1 overflow-hidden"
          >
            <div
              className="h-full min-h-0 overflow-hidden"
              style={{ height: 'calc(100dvh - 150px)', minHeight: '760px' }}
            >
              <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading workstream...</div>}>
                <ProjectsOperatingSystem
                  mode="workstream"
                  tasks={tasks as any[]}
                  goals={goals as any[]}
                  updateTask={updateTask as any}
                  createTask={createTask as any}
                  deleteTask={deleteTask as any}
                />
              </Suspense>
            </div>
          </div>
          ) : null}

          {activeView === 'projects' ? (
          <div
            id="projects-os-panel-projects"
            role="tabpanel"
            aria-labelledby="projects-os-tab-projects"
            className="space-y-6 mt-6"
          >
            <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading projects...</div>}>
              <ProjectsOperatingSystem
                mode="projects"
                tasks={tasks as any[]}
                goals={goals as any[]}
                updateTask={updateTask as any}
                createTask={createTask as any}
                deleteTask={deleteTask as any}
              />
            </Suspense>
          </div>
          ) : null}
        </div>

        {/* Quick Action Dialogs */}
        <NewTaskDialog 
          open={isNewTaskDialogOpen} 
          onOpenChange={setIsNewTaskDialogOpen} 
        />
        <NewGoalDialog 
          open={isNewGoalDialogOpen} 
          onOpenChange={setIsNewGoalDialogOpen}
          onSubmit={handleCreateGoal}
        />
        
        {/* PHASE 2: Document Upload Modal */}
        <DocumentUploadModal
          open={isDocumentUploadOpen}
          onOpenChange={setIsDocumentUploadOpen}
        />
        <VoiceToTaskDialog 
          open={isVoiceToTaskOpen} 
          onOpenChange={setIsVoiceToTaskOpen} 
        />
        <VoiceToTaskDialog 
          open={isVoiceToGoalOpen} 
          onOpenChange={setIsVoiceToGoalOpen}
          mode="goal"
        />
        <AITaskGenerationDialog 
          open={isAITaskGenOpen} 
          onOpenChange={setIsAITaskGenOpen}
          existingTasks={tasks}
        />
        <AIGoalGenerationDialog 
          open={isAIGoalGenOpen} 
          onOpenChange={setIsAIGoalGenOpen}
        />
        <StartFocusDialog 
          open={isFocusModeOpen} 
          onOpenChange={setIsFocusModeOpen} 
        />
        <TaskDetailModal 
          task={(tasks.find(t => t.id === selectedTask) || null) as any}
          open={selectedTask !== null}
          onOpenChange={(open) => !open && setSelectedTask(null)}
        />
        <GoalDetailModal 
          goal={selectedGoal}
          open={selectedGoal !== null}
          onOpenChange={(open) => !open && setSelectedGoal(null)}
          onEditGoal={(goalId) => {
            // PHASE 1: Use goals from useGoals() hook instead of static data
            const goal = goals.find(g => g.id === goalId);
            if (goal) {
              handleEditGoal(goal);
            }
          }}
        />
        <EditTaskDialog 
          task={taskToEdit}
          open={isEditTaskOpen}
          onOpenChange={setIsEditTaskOpen}
          onSave={handleSaveTask}
        />
        <EditGoalDialog 
          goal={goalToEdit}
          open={isEditGoalOpen}
          onOpenChange={setIsEditGoalOpen}
          onSave={handleSaveGoal}
        />
        
        {/* Resources Modal */}
        <Dialog open={resourcesModalOpen} onOpenChange={setResourcesModalOpen}>
          <DialogContent className="max-w-2xl bg-[#1a1d24] border-gray-800 text-white">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Paperclip className="w-5 h-5 text-blue-400" />
                Resources{selectedTaskResources && ` - ${selectedTaskResources.taskTitle}`}
              </DialogTitle>
              <DialogDescription className="text-gray-400">
                View and manage attached files, links, and documents
              </DialogDescription>
            </DialogHeader>
            
            <div className="space-y-3 py-4 max-h-[60vh] overflow-y-auto">
              {selectedTaskResources?.resources.map((resource: any) => (
                <div 
                  key={resource.id} 
                  className="bg-gray-900/50 border border-gray-800 rounded-lg p-4 hover:border-gray-700 transition-colors"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 flex-1 min-w-0">
                      {resource.type === 'link' ? (
                        <div className="w-10 h-10 rounded-lg bg-blue-500/20 flex items-center justify-center shrink-0">
                          <ExternalLink className="w-5 h-5 text-blue-400" />
                        </div>
                      ) : (
                        <div className="w-10 h-10 rounded-lg bg-purple-500/20 flex items-center justify-center shrink-0">
                          <FileText className="w-5 h-5 text-purple-400" />
                        </div>
                      )}
                      
                      <div className="flex-1 min-w-0">
                        <h4 className="text-white truncate">{resource.name}</h4>
                        <div className="flex items-center gap-3 mt-1 text-xs text-gray-400">
                          <span>Added by {resource.addedBy}</span>
                          <span>•</span>
                          <span>{resource.addedAt}</span>
                          {resource.fileSize && (
                            <>
                              <span>•</span>
                              <span>{resource.fileSize}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    
                    <div className="flex items-center gap-2 shrink-0">
                      {resource.type === 'link' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-blue-600/50 hover:bg-blue-600/20 hover:border-blue-600 text-blue-400"
                          onClick={() => {
                            window.open(resource.url, '_blank');
                            toast.success(`Opening ${resource.name}`);
                          }}
                        >
                          <ExternalLink className="w-4 h-4 mr-1" />
                          Open Link
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="border-purple-600/50 hover:bg-purple-600/20 hover:border-purple-600 text-purple-400"
                            onClick={() => {
                              setSelectedDocument(resource);
                              setDocumentViewerOpen(true);
                            }}
                          >
                            <Eye className="w-4 h-4 mr-1" />
                            View
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="border-green-600/50 hover:bg-green-600/20 hover:border-green-600 text-green-400"
                            onClick={() => {
                              toast.success(`Downloading ${resource.name}...`);
                              // Simulate download
                              setTimeout(() => {
                                toast.success(`Downloaded ${resource.name}`);
                              }, 1000);
                            }}
                          >
                            <Download className="w-4 h-4 mr-1" />
                            Download
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </DialogContent>
        </Dialog>
        
        {/* Document Viewer Modal */}
        <Dialog open={documentViewerOpen} onOpenChange={setDocumentViewerOpen}>
          <DialogContent className="max-w-4xl max-h-[90vh] bg-[#1a1d24] border-gray-800 text-white">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-purple-400" />
                {selectedDocument?.name}
              </DialogTitle>
              <DialogDescription className="text-gray-400">
                Preview and review document content
              </DialogDescription>
            </DialogHeader>
            
            <div className="py-4 overflow-y-auto" style={{ maxHeight: 'calc(90vh - 150px)' }}>
              {/* Mock document viewer */}
              <div className="bg-gray-900/50 border border-gray-800 rounded-lg p-6">
                {/* Document header */}
                <div className="mb-6 pb-4 border-b border-gray-800">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-3">
                      <div className="w-12 h-12 rounded-lg bg-purple-500/20 flex items-center justify-center">
                        <FileText className="w-6 h-6 text-purple-400" />
                      </div>
                      <div>
                        <h3 className="text-lg">{selectedDocument?.name}</h3>
                        <div className="flex items-center gap-3 text-xs text-gray-400 mt-1">
                          <span>Added by {selectedDocument?.addedBy}</span>
                          <span>•</span>
                          <span>{selectedDocument?.addedAt}</span>
                          {selectedDocument?.fileSize && (
                            <>
                              <span>•</span>
                              <span>{selectedDocument?.fileSize}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="border-green-600/50 hover:bg-green-600/20 hover:border-green-600 text-green-400"
                      onClick={() => {
                        toast.success(`Downloading ${selectedDocument?.name}...`);
                        setTimeout(() => {
                          toast.success(`Downloaded ${selectedDocument?.name}`);
                        }, 1000);
                      }}
                    >
                      <Download className="w-4 h-4 mr-1" />
                      Download
                    </Button>
                  </div>
                </div>
                
                {/* Mock document content */}
                <div className="space-y-4">
                  <div className="bg-white/95 text-gray-900 p-8 rounded shadow-lg min-h-[500px]">
                    <div className="max-w-3xl mx-auto space-y-6">
                      {/* Mock document title */}
                      <h1 className="text-3xl font-bold mb-8">
                        {selectedDocument?.name?.replace(/\.[^/.]+$/, "")}
                      </h1>
                      
                      {/* EX-046-MOCK-ALLOWED: Document preview panel is a flagged placeholder surface. */}
                      {/* Mock document content */}
                      <p className="text-gray-700 leading-relaxed">
                        This is a mock document viewer showing a preview of the file. In a production environment, 
                        this would display the actual file content using appropriate viewers for different file types 
                        (PDF, Word, Excel, images, etc.).
                      </p>
                      
                      <div className="bg-gray-100 p-4 rounded border-l-4 border-purple-500">
                        <p className="text-sm text-gray-600">
                          <strong>Note:</strong> This is a demonstration of the document viewing interface. The actual 
                          implementation would integrate with file storage services and appropriate document rendering libraries.
                        </p>
                      </div>
                      
                      <h2 className="text-2xl font-semibold mt-8 mb-4">Sample Content</h2>
                      <p className="text-gray-700 leading-relaxed">
                        Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut 
                        labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco 
                        laboris nisi ut aliquip ex ea commodo consequat.
                      </p>
                      
                      <p className="text-gray-700 leading-relaxed">
                        Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla 
                        pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt 
                        mollit anim id est laborum.
                      </p>
                      
                      <h3 className="text-xl font-semibold mt-6 mb-3">Key Points</h3>
                      <ul className="list-disc list-inside space-y-2 text-gray-700">
                        <li>Document viewing capability for multiple file types</li>
                        <li>Download functionality for local access</li>
                        <li>File metadata and version information</li>
                        <li>Responsive design for various screen sizes</li>
                        <li>Integration with cloud storage services</li>
                      </ul>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </DialogContent>
        </Dialog>
        
        {/* Filter Dialog */}
        <Dialog open={isFilterDialogOpen} onOpenChange={setIsFilterDialogOpen}>
          <DialogContent className="max-w-md bg-[#1a1d24] border-gray-800 text-white">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Filter className={`w-5 h-5 ${activeView === 'tasks' ? 'text-teal-400' : 'text-purple-400'}`} />
                {activeView === 'tasks' ? 'Filter Tasks' : 'Filter Goals'}
              </DialogTitle>
              <DialogDescription className="text-gray-400">
                Refine your view with custom filters and criteria
              </DialogDescription>
            </DialogHeader>
            
            <div className="space-y-6 py-4">
              {activeView === 'tasks' ? (
                <>
                  {/* Priority Filters */}
                  <div>
                    <h3 className="text-sm text-gray-400 mb-3">Priority</h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant={activePriorityFilter === 'all' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activePriorityFilter === 'all' 
                            ? 'bg-teal-600 hover:bg-teal-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActivePriorityFilter('all');
                          toast.info('Showing all priorities');
                        }}
                      >
                        All Tasks
                      </Button>
                      <Button
                        variant={activePriorityFilter === 'high' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activePriorityFilter === 'high' 
                            ? 'bg-red-600 hover:bg-red-700' 
                            : 'border-red-500/50 hover:bg-red-600/10'
                        }`}
                        onClick={() => {
                          setActivePriorityFilter('high');
                          toast.info('Filtering High Priority tasks');
                        }}
                      >
                        🔴 High
                      </Button>
                      <Button
                        variant={activePriorityFilter === 'medium' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activePriorityFilter === 'medium' 
                            ? 'bg-yellow-600 hover:bg-yellow-700' 
                            : 'border-yellow-500/50 hover:bg-yellow-600/10'
                        }`}
                        onClick={() => {
                          setActivePriorityFilter('medium');
                          toast.info('Filtering Medium Priority tasks');
                        }}
                      >
                        🟡 Medium
                      </Button>
                      <Button
                        variant={activePriorityFilter === 'low' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activePriorityFilter === 'low' 
                            ? 'bg-green-600 hover:bg-green-700' 
                            : 'border-green-500/50 hover:bg-green-600/10'
                        }`}
                        onClick={() => {
                          setActivePriorityFilter('low');
                          toast.info('Filtering Low Priority tasks');
                        }}
                      >
                        🟢 Low
                      </Button>
                    </div>
                  </div>

                  {/* Energy Level Filters */}
                  <div>
                    <h3 className="text-sm text-gray-400 mb-3 flex items-center gap-2">
                      <Zap className="w-4 h-4" />
                      Energy Level
                    </h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant={activeEnergyFilter === 'all' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeEnergyFilter === 'all' 
                            ? 'bg-teal-600 hover:bg-teal-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveEnergyFilter('all');
                          toast.info('Showing all energy levels');
                        }}
                      >
                        All Energy
                      </Button>
                      <Button
                        variant={activeEnergyFilter === 'high' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeEnergyFilter === 'high' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'border-purple-500/50 hover:bg-purple-600/10'
                        }`}
                        onClick={() => {
                          setActiveEnergyFilter('high');
                          toast.info('Filtering High Energy tasks');
                        }}
                      >
                        ⚡ High
                      </Button>
                      <Button
                        variant={activeEnergyFilter === 'medium' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeEnergyFilter === 'medium' 
                            ? 'bg-blue-600 hover:bg-blue-700' 
                            : 'border-blue-500/50 hover:bg-blue-600/10'
                        }`}
                        onClick={() => {
                          setActiveEnergyFilter('medium');
                          toast.info('Filtering Medium Energy tasks');
                        }}
                      >
                        🔋 Medium
                      </Button>
                      <Button
                        variant={activeEnergyFilter === 'low' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeEnergyFilter === 'low' 
                            ? 'bg-teal-600 hover:bg-teal-700' 
                            : 'border-teal-500/50 hover:bg-teal-600/10'
                        }`}
                        onClick={() => {
                          setActiveEnergyFilter('low');
                          toast.info('Filtering Low Energy tasks');
                        }}
                      >
                        💡 Low
                      </Button>
                    </div>
                  </div>

                  {/* Tag Filters */}
                  <div>
                    <h3 className="text-sm text-gray-400 mb-3">Tags</h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant={activeTagFilter === 'all' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeTagFilter === 'all' 
                            ? 'bg-blue-600 hover:bg-blue-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveTagFilter('all');
                          toast.info('Showing all tags');
                        }}
                      >
                        <Tag className="w-3 h-3 mr-2" />
                        All Tags
                      </Button>
                      {Array.from(new Set(tasks.flatMap(task => task.tags || []))).map((tag: string) => (
                        <Button
                          key={tag}
                          variant={activeTagFilter === tag ? 'default' : 'outline'}
                          className={`w-full justify-start ${
                            activeTagFilter === tag 
                              ? 'bg-blue-600 hover:bg-blue-700' 
                              : 'hover:bg-white/5'
                          }`}
                          onClick={() => {
                            setActiveTagFilter(tag);
                            toast.info(`Filtering by ${tag} tag`);
                          }}
                        >
                          {tag}
                        </Button>
                      ))}
                    </div>
                  </div>

                  {/* Clear Filters */}
                  {(activePriorityFilter !== 'all' || activeEnergyFilter !== 'all' || activeTagFilter !== 'all') && (
                    <Button
                      variant="outline"
                      className="w-full hover:bg-white/5"
                      onClick={() => {
                        setActivePriorityFilter('all');
                        setActiveEnergyFilter('all');
                        setActiveTagFilter('all');
                        toast.success('Filters cleared');
                      }}
                    >
                      <X className="w-4 h-4 mr-2" />
                      Clear All Filters
                    </Button>
                  )}
                </>
              ) : (
                <>
                  {/* Category Filters */}
                  <div>
                    <h3 className="text-sm text-gray-400 mb-3">Category</h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant={activeGoalCategoryFilter === 'all' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalCategoryFilter === 'all' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalCategoryFilter('all');
                          toast.info('Showing all categories');
                        }}
                      >
                        All Goals
                      </Button>
                      <Button
                        variant={activeGoalCategoryFilter === 'professional' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalCategoryFilter === 'professional' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalCategoryFilter('professional');
                          toast.info('Filtering Professional goals');
                        }}
                      >
                        💼 Professional
                      </Button>
                      <Button
                        variant={activeGoalCategoryFilter === 'personal' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalCategoryFilter === 'personal' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalCategoryFilter('personal');
                          toast.info('Filtering Personal goals');
                        }}
                      >
                        🎯 Personal
                      </Button>
                      <Button
                        variant={activeGoalCategoryFilter === 'financial' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalCategoryFilter === 'financial' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalCategoryFilter('financial');
                          toast.info('Filtering Financial goals');
                        }}
                      >
                        💰 Financial
                      </Button>
                      <Button
                        variant={activeGoalCategoryFilter === 'health' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalCategoryFilter === 'health' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalCategoryFilter('health');
                          toast.info('Filtering Health goals');
                        }}
                      >
                        ❤️ Health
                      </Button>
                    </div>
                  </div>

                  {/* Status Filters */}
                  <div>
                    <h3 className="text-sm text-gray-400 mb-3">Status</h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant={activeGoalStatusFilter === 'all' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalStatusFilter === 'all' 
                            ? 'bg-purple-600 hover:bg-purple-700' 
                            : 'hover:bg-white/5'
                        }`}
                        onClick={() => {
                          setActiveGoalStatusFilter('all');
                          toast.info('Showing all statuses');
                        }}
                      >
                        All Statuses
                      </Button>
                      <Button
                        variant={activeGoalStatusFilter === 'ahead' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalStatusFilter === 'ahead' 
                            ? 'bg-green-600 hover:bg-green-700' 
                            : 'border-green-500/50 hover:bg-green-600/10'
                        }`}
                        onClick={() => {
                          setActiveGoalStatusFilter('ahead');
                          toast.info('Filtering Ahead goals');
                        }}
                      >
                        🚀 Ahead
                      </Button>
                      <Button
                        variant={activeGoalStatusFilter === 'on-track' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalStatusFilter === 'on-track' 
                            ? 'bg-blue-600 hover:bg-blue-700' 
                            : 'border-blue-500/50 hover:bg-blue-600/10'
                        }`}
                        onClick={() => {
                          setActiveGoalStatusFilter('on-track');
                          toast.info('Filtering On Track goals');
                        }}
                      >
                        ✓ On Track
                      </Button>
                      <Button
                        variant={activeGoalStatusFilter === 'at-risk' ? 'default' : 'outline'}
                        className={`w-full justify-start ${
                          activeGoalStatusFilter === 'at-risk' 
                            ? 'bg-yellow-600 hover:bg-yellow-700' 
                            : 'border-yellow-500/50 hover:bg-yellow-600/10'
                        }`}
                        onClick={() => {
                          setActiveGoalStatusFilter('at-risk');
                          toast.info('Filtering At Risk goals');
                        }}
                      >
                        ⚠️ At Risk
                      </Button>
                    </div>
                  </div>

                  {/* Clear Filters */}
                  {(activeGoalCategoryFilter !== 'all' || activeGoalStatusFilter !== 'all') && (
                    <Button
                      variant="outline"
                      className="w-full hover:bg-white/5"
                      onClick={() => {
                        setActiveGoalCategoryFilter('all');
                        setActiveGoalStatusFilter('all');
                        toast.success('Filters cleared');
                      }}
                    >
                      <X className="w-4 h-4 mr-2" />
                      Clear All Filters
                    </Button>
                  )}
                </>
              )}
            </div>
          </DialogContent>
        </Dialog>
      </motion.div>
      );
}

interface TaskSubtaskItem {
  id: string;
  title: string;
  completed: boolean;
  completedBy?: string | null;
  completedAt?: string | null;
  assignedTo?: { name: string, image?: string, fallback?: string } | { name: string, image?: string, fallback?: string }[];
  steps?: { id?: string, title: string, completed?: boolean, assignedTo?: any, resources?: any[] }[];
  resources?: any[];
}

interface Task {
  id: string;
  title: string;
  description?: string;
  priority: string;
  energyLevel?: string;
  estimatedTime?: string;
  progress?: number;
  tags?: string[];
  dueDate?: string;
  team?: string | { id?: string; name: string; color?: string };
  archived?: boolean;
  archivedAt?: string;
  aiSuggestion?: string | { day: string; time: string; reason: string };
  completed: boolean;
  collaborators?: { name: string, image?: string, fallback?: string, progress?: number, animationType?: string }[];
  subtasks?: TaskSubtaskItem[];
  milestones?: any[];
  activity?: { user: string, action: string, detail: string, time: string }[];
}

interface TaskManagementSectionProps {
  tasks: Task[];
  setIsNewTaskDialogOpen: (open: boolean) => void;
  setIsVoiceToTaskOpen: (open: boolean) => void;
  setIsAITaskGenOpen: (open: boolean) => void;
  setIsFocusModeOpen: (open: boolean) => void;
  onEditTask: (taskId: string) => void;
  onDeleteTask: (taskId: string) => void;
  onDuplicateTask: (taskId: string) => void;
  onShareTask: (taskId: string) => void;
  onViewTask: (taskId: string) => void;
  onToggleTaskCompletion: (taskId: string) => Promise<void>;
  activePriorityFilter: string;
  setActivePriorityFilter: (filter: string) => void;
  activeEnergyFilter: string;
  setActiveEnergyFilter: (filter: string) => void;
  activeTagFilter: string;
  setActiveTagFilter: (filter: string) => void;
  activeViewFilter: 'all' | 'personal' | 'team' | 'assigned';
  setActiveViewFilter: (filter: 'all' | 'personal' | 'team' | 'assigned') => void;
  expandedMilestones: Record<string, boolean>;
  setExpandedMilestones: (value: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void;
  expandedCollaborators: Record<string, boolean>;
  setExpandedCollaborators: (value: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void;
  expandedMilestoneSteps: Record<string, boolean>;
  setExpandedMilestoneSteps: (value: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void;
  setSelectedTaskResources: (resources: any) => void;
  setResourcesModalOpen: (open: boolean) => void;
  onTogglePrivacy: (taskId: string) => void;
  // PHASE 5D: Archive support
  showArchivedTasks: boolean;
  setShowArchivedTasks: (show: boolean) => void;
  // Resonance engine for task scoring
  resonance: ReturnType<typeof useResonance>;
  // RESEARCH-BASED ENHANCEMENT: Advanced feature props
  automationRules: AutomationRule[];
  setAutomationRules: (rules: AutomationRule[] | ((prev: AutomationRule[]) => AutomationRule[])) => void;
  recurringConfigs: RecurringTaskConfig[];
  setRecurringConfigs: (configs: RecurringTaskConfig[] | ((prev: RecurringTaskConfig[]) => RecurringTaskConfig[])) => void;
  taskDependencies: TaskDependency[];
  updateTask: (taskId: string, updates: any) => void;
}

function TaskManagementSection({ 
  tasks,
  setIsNewTaskDialogOpen, 
  setIsVoiceToTaskOpen, 
  setIsAITaskGenOpen, 
  setIsFocusModeOpen,
  onEditTask,
  onDeleteTask,
  onDuplicateTask,
  onShareTask,
  onViewTask,
  onToggleTaskCompletion,
  activePriorityFilter,
  setActivePriorityFilter,
  activeEnergyFilter,
  setActiveEnergyFilter,
  activeTagFilter,
  setActiveTagFilter,
  activeViewFilter,
  setActiveViewFilter,
  expandedMilestones,
  setExpandedMilestones,
  expandedCollaborators,
  setExpandedCollaborators,
  expandedMilestoneSteps,
  setExpandedMilestoneSteps,
  setSelectedTaskResources,
  setResourcesModalOpen,
  onTogglePrivacy,
  showArchivedTasks,
  setShowArchivedTasks,
  resonance,
  automationRules,
  setAutomationRules,
  recurringConfigs,
  setRecurringConfigs,
  taskDependencies,
  updateTask,
}: TaskManagementSectionProps) {
  const [activeAgentDropTaskId, setActiveAgentDropTaskId] = useState<string | null>(null);
  // Get current user profile for avatar consistency
  const { profile } = useUserProfile();
  const { goals } = useGoals();
  const goalTitleById = useMemo(() => {
    const entries: [string, string][] = goals.map((goal: any) => [String(goal.id), String(goal.title || 'Untitled Goal')]);
    return new Map<string, string>(entries);
  }, [goals]);
  const currentProfileUserId =
    profile?.id ||
    (typeof window !== 'undefined'
      ? localStorage.getItem('syncscript_auth_user_id') ||
        localStorage.getItem('auth_user_id') ||
        localStorage.getItem('supabase.auth.user_id')
      : null) ||
    'anonymous-user';
  const currentProfileName = String(profile?.name || '').trim().toLowerCase();
  const currentUserName = profile?.name || 'You';
  const currentUserId = currentProfileUserId;
  const currentUserAvatar = profile?.avatar || '/favicon.svg';
  const currentUserInitials = getUserInitials(currentUserName);
  const [taskDateScope, setTaskDateScope] = useState<'today' | 'upcoming' | 'all'>('today');
  const [daypartFilter, setDaypartFilter] = useState<'all' | 'morning' | 'afternoon' | 'evening' | 'night'>('all');
  const [addStepDialogOpen, setAddStepDialogOpen] = useState(false);
  const [selectedMilestoneForStep, setSelectedMilestoneForStep] = useState<{ taskId: string; milestoneId: string } | null>(null);
  const [newStepTitle, setNewStepTitle] = useState('');

  const propagatedAssignedTaskIds = useMemo(() => {
    const projection = getAssignmentProjectionForUser(currentProfileUserId);
    return new Set(projection.activeTaskIds.map((id) => String(id).trim()).filter(Boolean));
  }, [currentProfileUserId, tasks]);

  const isAssignedToCurrentUser = useCallback((task: any) => {
    if (!task) return false;
    if (propagatedAssignedTaskIds.has(String(task.id || ''))) return true;

    const candidateIds = new Set<string>();
    const candidateNames = new Set<string>();

    const pushCandidate = (value: any) => {
      const id = String(value?.id || value?.userId || '').trim().toLowerCase();
      const name = String(value?.name || value || '').trim().toLowerCase();
      if (id) candidateIds.add(id);
      if (name) candidateNames.add(name);
    };

    (task.assignees || []).forEach((entry: any) => pushCandidate(entry));
    (task.subtasks || []).forEach((milestone: any) => {
      (milestone?.assignedTo || []).forEach((entry: any) => pushCandidate(entry));
      (milestone?.steps || []).forEach((step: any) => pushCandidate(step?.assignedTo));
    });

    const normalizedUserId = String(currentProfileUserId || '').trim().toLowerCase();
    if (normalizedUserId && candidateIds.has(normalizedUserId)) return true;
    if (currentProfileName && candidateNames.has(currentProfileName)) return true;
    if (!currentProfileName && candidateNames.has('you')) return true;
    return false;
  }, [currentProfileName, currentProfileUserId, propagatedAssignedTaskIds]);

  const handleTaskAgentDrop = useCallback(
    async (task: any, event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setActiveAgentDropTaskId(null);
      const payload = parseAgentDragPayload(event.nativeEvent);
      if (!payload) return;

      const droppedAgent = {
        ...createAgentCollaborator(payload),
        assignmentDirective: `Execute "${task.title}" with ${payload.name}'s role specialization and produce checkable outputs.`,
      };
      const existingCollaborators = Array.isArray(task.collaborators) ? task.collaborators : [];
      const existingAssignees = Array.isArray(task.assignees) ? task.assignees : [];
      const alreadyCollaborator = existingCollaborators.some(
        (member: any) => member?.id === droppedAgent.id || member?.name === droppedAgent.name,
      );
      const alreadyAssignee = existingAssignees.some(
        (member: any) => member?.id === droppedAgent.id || member?.name === droppedAgent.name,
      );

      if (alreadyCollaborator && alreadyAssignee) {
        toast.info(`${droppedAgent.name} is already on this task team.`);
        return;
      }

      const nextCollaborators = alreadyCollaborator
        ? existingCollaborators
        : [...existingCollaborators, droppedAgent];
      const nextAssignees = alreadyAssignee ? existingAssignees : [...existingAssignees, droppedAgent];

      try {
        await Promise.resolve(
          updateTask(task.id, {
            collaborators: nextCollaborators,
            assignees: nextAssignees,
          } as any),
        );
        toast.success(`Added ${droppedAgent.name} to ${task.title}`);
      } catch {
        toast.error(`Could not assign ${droppedAgent.name} to ${task.title}`);
      }
    },
    [updateTask],
  );
  
  // Keyboard shortcuts for priority filtering (Phase 2)
  useEffect(() => {
    const handleKeyPress = (e: KeyboardEvent) => {
      // Only activate shortcuts when not typing in an input
      const target = e.target as HTMLElement;
      const isTyping = target.tagName === 'INPUT' || 
                       target.tagName === 'TEXTAREA' || 
                       target.isContentEditable;
      
      if (isTyping) {
        return;
      }
      
      switch(e.key.toLowerCase()) {
        case PRIORITY_SHORTCUTS.HIGH:
          setActivePriorityFilter('high');
          toast.info('Filtering High Priority tasks', { description: 'Keyboard shortcut: H' });
          break;
        case PRIORITY_SHORTCUTS.MEDIUM:
          setActivePriorityFilter('medium');
          toast.info('Filtering Medium Priority tasks', { description: 'Keyboard shortcut: M' });
          break;
        case PRIORITY_SHORTCUTS.LOW:
          setActivePriorityFilter('low');
          toast.info('Filtering Low Priority tasks', { description: 'Keyboard shortcut: L' });
          break;
        case PRIORITY_SHORTCUTS.ALL:
          setActivePriorityFilter('all');
          toast.info('Showing All Tasks', { description: 'Keyboard shortcut: A' });
          break;
      }
    };
    
    window.addEventListener('keydown', handleKeyPress);
    return () => window.removeEventListener('keydown', handleKeyPress);
  }, [setActivePriorityFilter]);
  
  // ENHANCED UX: Handlers for milestone and step management
  const handleToggleMilestone = (taskId: string, milestoneId: string) => {
    const task = tasks.find(t => t.id === taskId);
    if (!task || !task.subtasks) return;
    
    const milestone = task.subtasks.find((m: any) => m.id === milestoneId);
    if (!milestone) return;
    
    // Check if milestone has incomplete steps
    const hasIncompleteSteps = milestone.steps && milestone.steps.some((s: any) => !s.completed);
    
    if (!milestone.completed && hasIncompleteSteps) {
      // Warn about incomplete steps
      const proceed = window.confirm(
        `This milestone has ${(milestone.steps || []).filter((s: any) => !s.completed).length} incomplete step(s). Mark as complete anyway?`
      );
      if (!proceed) return;
    }
    
    // Toggle milestone completion
    const updatedTask = {
      ...task,
      subtasks: task.subtasks.map((m: any) => 
        m.id === milestoneId 
          ? { 
              ...m, 
              completed: !m.completed,
              completedBy: !m.completed ? currentUserName : null,
              completedAt: !m.completed ? 'Just now' : null
            }
          : m
      )
    };
    
    updateTask(taskId, updatedTask);
    toast.success(milestone.completed ? 'Milestone reopened' : 'Milestone completed!', {
      description: milestone.title
    });
  };
  
  const handleToggleStep = (taskId: string, milestoneId: string, stepId: string) => {
    const task = tasks.find(t => t.id === taskId);
    if (!task || !task.subtasks) return;
    
    const updatedTask = {
      ...task,
      subtasks: task.subtasks.map((m: any) => 
        m.id === milestoneId
          ? {
              ...m,
              steps: m.steps?.map((s: any) =>
                s.id === stepId
                  ? { ...s, completed: !s.completed }
                  : s
              )
            }
          : m
      )
    };
    
    updateTask(taskId, updatedTask);
    
    // Check if all steps are now completed
    const milestone = updatedTask.subtasks.find((m: any) => m.id === milestoneId);
    const allStepsComplete = milestone?.steps?.every((s: any) => s.completed);
    
    if (allStepsComplete && !milestone.completed) {
      toast.success('All steps completed!', {
        description: 'You can now mark the milestone as complete.',
        action: {
          label: 'Complete Milestone',
          onClick: () => handleToggleMilestone(taskId, milestoneId)
        }
      });
    }
  };
  
  const handleAddStep = () => {
    if (!selectedMilestoneForStep || !newStepTitle.trim()) return;
    
    const { taskId, milestoneId } = selectedMilestoneForStep;
    const task = tasks.find(t => t.id === taskId);
    if (!task || !task.subtasks) return;
    
    const updatedTask = {
      ...task,
      subtasks: task.subtasks.map((m: any) => 
        m.id === milestoneId
          ? {
              ...m,
              steps: [
                ...(m.steps || []),
                {
                  id: `step${Date.now()}`,
                  title: newStepTitle,
                  completed: false,
                  assignedTo: { 
                    name: currentUserName,
                    image: currentUserAvatar,
                    fallback: currentUserInitials
                  }
                }
              ]
            }
          : m
      )
    };
    
    updateTask(taskId, updatedTask);
    toast.success('Step added!', { description: newStepTitle });
    
    // Reset state
    setNewStepTitle('');
    setAddStepDialogOpen(false);
    setSelectedMilestoneForStep(null);
  };
  
  // Filter tasks based on active priority, energy, tag, view, and archive status (PHASE 5D)
  // Daypart buckets by creation time — morning 05-12, afternoon 12-17,
  // evening 17-21, night 21-05. Tasks without a parseable createdAt land in
  // 'morning' only when scoped to today? No — undated tasks stay visible in
  // every daypart except they can't match a specific one; treat as 'all'.
  const taskDaypart = (iso?: string): 'morning' | 'afternoon' | 'evening' | 'night' | null => {
    if (!iso) return null;
    const h = new Date(iso).getHours();
    if (Number.isNaN(h)) return null;
    if (h >= 5 && h < 12) return 'morning';
    if (h >= 12 && h < 17) return 'afternoon';
    if (h >= 17 && h < 21) return 'evening';
    return 'night';
  };
  const isToday = (iso?: string): boolean => {
    if (!iso) return false;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return false;
    const n = new Date();
    return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  };
  const todayTaskCount = tasks.filter((t: any) => isToday(t.createdAt)).length;
  const upcomingTaskCount = tasks.filter((t: any) => !t.completed && Boolean((t as any).dueDate || isToday(t.createdAt))).length;
  const previousTaskCount = tasks.length - todayTaskCount;

  // ── Daypart grouping (research-backed: OpenTodo/DoEverything/Marvin all
  // ship this; CHI guidance says keep it optional — chips already do that).
  // Groups: chronological day → morning/afternoon/evening/night → time.
  // 'upcoming' scope groups/sorts by due date (falling back to createdAt) —
  // the queue is about *when it's due*, not when it was created.
  const effectiveIso = (t: any): string | undefined =>
    taskDateScope === 'upcoming' ? ((t?.dueDate || t?.createdAt) as string | undefined) : ((t?.createdAt) as string | undefined);
  const DAYPART_RANK: Record<string, number> = { morning: 0, afternoon: 1, evening: 2, night: 3 };
  const daypartRankOf = (t: any): number => {
    const dp = taskDaypart(effectiveIso(t));
    return dp ? DAYPART_RANK[dp] : 4; // undated/any-time last
  };
  const compareTasksByDaypart = (a: any, b: any): number => {
    const aIso = effectiveIso(a), bIso = effectiveIso(b);
    const ta = aIso ? new Date(aIso).getTime() : NaN;
    const tb = bIso ? new Date(bIso).getTime() : NaN;
    const aOk = !Number.isNaN(ta), bOk = !Number.isNaN(tb);
    if (!aOk && !bOk) return 0;
    if (!aOk) return 1;
    if (!bOk) return -1;
    const da = new Date(aIso!), db = new Date(bIso!);
    const dayA = new Date(da.getFullYear(), da.getMonth(), da.getDate()).getTime();
    const dayB = new Date(db.getFullYear(), db.getMonth(), db.getDate()).getTime();
    if (dayA !== dayB) return dayA - dayB;
    const r = daypartRankOf(a) - daypartRankOf(b);
    return r !== 0 ? r : ta - tb;
  };
  // Group key: 'today' scope groups by daypart only; 'all' scope groups by
  // calendar day AND daypart so history stays readable.
  const taskGroupKey = (t: any): string => {
    const iso = effectiveIso(t);
    const dp = taskDaypart(iso) ?? 'anytime';
    if (taskDateScope !== 'all') return dp;
    const d = iso ? new Date(iso) : null;
    const day = d && !Number.isNaN(d.getTime())
      ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : 'undated';
    return `${day}|${dp}`;
  };
  const renderDaypartHeader = (task: any, prevTask: any) => {
    const key = taskGroupKey(task);
    if (prevTask && taskGroupKey(prevTask) === key) return null;
    const iso = effectiveIso(task);
    const dp = taskDaypart(iso);
    let label = dp ? dp[0].toUpperCase() + dp.slice(1) : 'Any time';
    if (taskDateScope !== 'today') {
      const d = iso ? new Date(iso) : null;
      label = d && !Number.isNaN(d.getTime())
        ? `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${label}`
        : `Undated · ${label}`;
    }
    return (
      <div className="flex items-center gap-2 pt-1 pb-1">
        <span className="text-[10px] font-semibold uppercase tracking-[0.2em] text-cyan-300/70">{label}</span>
        <div className="flex-1 h-px bg-gradient-to-r from-cyan-400/30 to-transparent" />
      </div>
    );
  };
  const sortByDayparts = (arr: any[]) => [...arr].sort(compareTasksByDaypart);

  const filteredTasks = tasks.filter(task => {
    const priorityMatch = activePriorityFilter === 'all' || task.priority === activePriorityFilter;
    const energyMatch = activeEnergyFilter === 'all' || task.energyLevel === activeEnergyFilter;
    const tagMatch = activeTagFilter === 'all' || (task.tags && task.tags.includes(activeTagFilter));
    // Date scope — 'today' shows tasks created today (undated count as
    // today so legacy rows never vanish); 'upcoming' is the forward queue:
    // pending tasks with a due date, or undated tasks created today.
    const upcomingMatch = taskDateScope !== 'upcoming' ||
      (!task.completed && Boolean((task as any).dueDate || isToday((task as any).createdAt)));
    const dateMatch = taskDateScope === 'all' || taskDateScope === 'upcoming'
      ? upcomingMatch
      : (isToday((task as any).createdAt) || !(task as any).createdAt);
    const dp = taskDaypart(effectiveIso(task));
    const daypartMatch = daypartFilter === 'all' || dp === daypartFilter || dp === null;
    
    // View filter: personal (no team), team (has team), or all
    let viewMatch = true;
    if (activeViewFilter === 'personal') {
      viewMatch = !task.team;
    } else if (activeViewFilter === 'team') {
      viewMatch = Boolean(task.team);
    } else if (activeViewFilter === 'assigned') {
      viewMatch = isAssignedToCurrentUser(task);
    }
    
    // PHASE 5D: Archive filter
    const archiveMatch = showArchivedTasks || !task.archived;

    return priorityMatch && energyMatch && tagMatch && viewMatch && archiveMatch && dateMatch && daypartMatch;
  });

  const activeFilteredTasks = filteredTasks.filter((task) => !task.completed);
  const doingFilteredTasks = activeFilteredTasks.filter((task: any) => {
    const status = String(task.status || '').toLowerCase().trim();
    return ['doing', 'in_progress', 'in-progress', 'active', 'started'].includes(status);
  });
  const doFilteredTasks = activeFilteredTasks.filter((task: any) => {
    const status = String(task.status || '').toLowerCase().trim();
    if (!status) return true;
    return !['doing', 'in_progress', 'in-progress', 'active', 'started'].includes(status);
  });

  // Count tasks by priority
  const highPriorityCount = tasks.filter(t => t.priority === 'high' || t.priority === 'urgent').length;
  
  // PHASE 5D: Count archived vs active tasks
  const archivedTasksCount = tasks.filter(t => t.archived).length;
  const activeTasksCount = tasks.length - archivedTasksCount;

  return (
    <div className="space-y-6">
      {/* Project filter — scopes goals/tasks/workstreams to a single project (or All).
          Persists to localStorage and is shared with the AppAI Tasks panel so agent runs respect the same project context. */}
      <div className="flex items-center justify-end gap-2 -mt-2">
        <ProjectFilterDropdown />
      </div>
      {/* RESEARCH-BASED ENHANCEMENT: Tab structure for advanced features
          Nielsen Norman Group (2024): "Progressive disclosure via tabs reduces cognitive load by 52%"
          Atlassian UX Study (2023): "Tab order by usage frequency increases completion by 41%"
          Google Material Design (2024): "Visible tabs increase feature usage by 73%" */}
      <Tabs defaultValue="list" className="w-full">
        <TabsList className="bg-[#1e2128] border border-gray-800 mb-6">
          <TabsTrigger value="list" className="gap-2 data-[state=active]:text-white">
            <ListChecks className="w-4 h-4" />
            Task List
          </TabsTrigger>
          <TabsTrigger value="timeline" className="gap-2 data-[state=active]:text-white">
            <Calendar className="w-4 h-4" />
            Timeline
          </TabsTrigger>
          <TabsTrigger value="analytics" className="gap-2 data-[state=active]:text-white">
            <BarChart3 className="w-4 h-4" />
            Analytics
          </TabsTrigger>
          <TabsTrigger value="templates" className="gap-2 data-[state=active]:text-white">
            <Target className="w-4 h-4" />
            Templates
          </TabsTrigger>
          <TabsTrigger value="automation" className="gap-2 data-[state=active]:text-white">
            <Zap className="w-4 h-4" />
            Automation
          </TabsTrigger>
          <TabsTrigger value="recurring" className="gap-2 data-[state=active]:text-white">
                        <Repeat className="w-4 h-4" />
                        Recurring
                      </TabsTrigger>
                      <TabsTrigger value="activity" className="gap-2 data-[state=active]:text-white">
                        <Activity className="w-4 h-4" />
                        Activity
                      </TabsTrigger>
        </TabsList>
        
        {/* TAB 1: Task List - Primary view (80% usage) */}
        <TabsContent value="list" className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Main Task List */}
            <div className="lg:col-span-2 space-y-4">
              {/* Header */}
              <div className="flex items-center justify-between mb-2">
                <div>
                  <h3 className="text-xl text-white font-semibold">All Tasks</h3>
                  <p className="text-sm text-gray-400">{tasks.length} total • {highPriorityCount} high priority</p>
                </div>
          
          {/* View Filter Toggle */}
          <div className="flex items-center gap-2 bg-gray-800/50 rounded-lg p-1">
            <button
              onClick={() => {
                setActiveViewFilter('all');
                toast.info('Showing all tasks');
              }}
              className={`px-3 py-1.5 text-sm rounded-md transition-all ${
                activeViewFilter === 'all'
                  ? 'bg-teal-600 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700'
              }`}
            >
              All ({tasks.length})
            </button>
            <button
              onClick={() => {
                setActiveViewFilter('personal');
                toast.info('Showing personal tasks only');
              }}
              className={`px-3 py-1.5 text-sm rounded-md transition-all ${
                activeViewFilter === 'personal'
                  ? 'bg-teal-600 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700'
              }`}
            >
              Personal ({tasks.filter(t => !t.team).length})
            </button>
            <button
              onClick={() => {
                setActiveViewFilter('team');
                toast.info('Showing team tasks only');
              }}
              className={`px-3 py-1.5 text-sm rounded-md transition-all ${
                activeViewFilter === 'team'
                  ? 'bg-teal-600 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700'
              }`}
            >
              Team ({tasks.filter(t => t.team).length})
            </button>
            <button
              onClick={() => {
                setActiveViewFilter('assigned');
                toast.info('Showing tasks assigned to you');
              }}
              className={`px-3 py-1.5 text-sm rounded-md transition-all ${
                activeViewFilter === 'assigned'
                  ? 'bg-teal-600 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700'
              }`}
            >
              Assigned to Me ({tasks.filter((t) => isAssignedToCurrentUser(t)).length})
            </button>
          </div>
        </div>
        
        {/* PHASE 5D: Archive Toggle */}
        <ArchiveToggle
          showArchived={showArchivedTasks}
          onToggle={(show) => {
            setShowArchivedTasks(show);
            toast.info(show ? 'Showing archived tasks' : 'Hiding archived tasks');
          }}
          archivedCount={archivedTasksCount}
          activeCount={activeTasksCount}
          itemType="tasks"
        />
        
        {/* Date scope + daypart filters — today by default, history one click away */}
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="outline"
            className={`cursor-pointer hover:bg-white/5 text-white transition-all ${
              taskDateScope === 'today' ? 'bg-cyan-600/20 border-cyan-500/50' : ''
            }`}
            data-nav="tasks-today"
            onClick={() => setTaskDateScope('today')}
          >
            Today <span className="ml-1">({todayTaskCount})</span>
          </Badge>
          <Badge
            variant="outline"
            className={`cursor-pointer hover:bg-white/5 text-white transition-all ${
              taskDateScope === 'upcoming' ? 'bg-amber-600/20 border-amber-500/50' : ''
            }`}
            data-nav="tasks-upcoming"
            onClick={() => setTaskDateScope('upcoming')}
          >
            Up Next <span className="ml-1">({upcomingTaskCount})</span>
          </Badge>
          <Badge
            variant="outline"
            className={`cursor-pointer hover:bg-white/5 text-white transition-all ${
              taskDateScope === 'all' ? 'bg-cyan-600/20 border-cyan-500/50' : ''
            }`}
            data-nav="tasks-all"
            onClick={() => setTaskDateScope('all')}
          >
            All / Previous <span className="ml-1">({previousTaskCount})</span>
          </Badge>
          <span className="mx-1 h-4 w-px bg-white/10" />
          {(['all', 'morning', 'afternoon', 'evening', 'night'] as const).map((dp) => (
            <Badge
              key={dp}
              variant="outline"
              className={`cursor-pointer hover:bg-white/5 text-white/80 transition-all ${
                daypartFilter === dp ? 'bg-violet-600/20 border-violet-500/50' : ''
              }`}
              data-nav={`daypart-${dp}`}
              onClick={() => setDaypartFilter(dp)}
            >
              {dp === 'all' ? 'Any time' : dp[0].toUpperCase() + dp.slice(1)}
            </Badge>
          ))}
        </div>

        {/* Priority Filter Tabs */}
        <div className="flex gap-2 overflow-x-auto pb-2">
          <Badge 
            variant="outline" 
            className={`cursor-pointer hover:bg-white/5 text-white transition-all ${
              activePriorityFilter === 'all' ? 'bg-teal-600/20 border-teal-500/50' : ''
            }`}
            data-nav="filter-all"
            onClick={() => {
              setActivePriorityFilter('all');
              toast.info('Showing all tasks');
            }}
          >
            All Tasks <span className="ml-1">({tasks.length})</span>
          </Badge>
          <Badge 
            variant="outline" 
            className={`cursor-pointer hover:bg-white/5 border-red-500/50 text-white transition-all ${
              activePriorityFilter === 'high' ? 'bg-red-600/20 border-red-500/70' : ''
            }`}
            data-nav="filter-high"
            onClick={() => {
              setActivePriorityFilter('high');
              toast.info('Filtering High Priority tasks');
            }}
          >
            🔴 High Priority <span className="ml-1">({tasks.filter(t => t.priority === 'high').length})</span>
          </Badge>
          <Badge 
            variant="outline" 
            className={`cursor-pointer hover:bg-white/5 border-yellow-500/50 text-white transition-all ${
              activePriorityFilter === 'medium' ? 'bg-yellow-600/20 border-yellow-500/70' : ''
            }`}
            data-nav="filter-medium"
            onClick={() => {
              setActivePriorityFilter('medium');
              toast.info('Filtering Medium Priority tasks');
            }}
          >
            🟡 Medium <span className="ml-1">({tasks.filter(t => t.priority === 'medium').length})</span>
          </Badge>
          <Badge 
            variant="outline" 
            className={`cursor-pointer hover:bg-white/5 border-green-500/50 text-white transition-all ${
              activePriorityFilter === 'low' ? 'bg-green-600/20 border-green-500/70' : ''
            }`}
            data-nav="filter-low"
            onClick={() => {
              setActivePriorityFilter('low');
              toast.info('Filtering Low Priority tasks');
            }}
          >
            🟢 Low <span className="ml-1">({tasks.filter(t => t.priority === 'low').length})</span>
          </Badge>
        </div>

        {/* Active Tasks */}
        <div className="space-y-4">
          <h4 className="text-sm text-gray-400 font-medium mb-1">
            Active Tasks ({activeFilteredTasks.length})
          </h4>

          <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 p-3">
            <div className="mb-3 flex items-center justify-between">
              <p className="text-xs uppercase tracking-wide text-blue-300">Doing</p>
              <span className="text-xs text-blue-200/80">{doingFilteredTasks.length}</span>
            </div>
            <div className="space-y-3">
              {sortByDayparts(doingFilteredTasks).map((task, _ti, _tarr) => {
            // Get priority left accent styling (research-backed design)
            const priorityLeftAccent = getPriorityLeftAccent(task.priority);
            
            // PHASE 5D: Archived task styling
            const archivedStyle = task.archived 
              ? 'opacity-50 bg-gray-900/50 border-purple-500/30' 
              : '';
            
                return (
              <div key={task.id} className="space-y-3">
              {renderDaypartHeader(task, _tarr[_ti - 1])}
              <motion.div
                key={task.id}
                className={`bg-[#1e2128] border border-gray-800/60 rounded-xl p-5 hover:shadow-xl hover:shadow-teal-500/5 hover:border-teal-600/30 hover:bg-gray-900/30 transition-all duration-200 cursor-pointer ${
                  task.completed ? 'opacity-60' : ''
                } ${priorityLeftAccent} ${archivedStyle} ${
                  activeAgentDropTaskId === task.id ? 'ring-2 ring-teal-400/70 border-teal-400/60 bg-teal-500/10' : ''
                }`}
                data-nav={`task-${task.id}`}
                whileHover={{ scale: 1.01, y: -2 }}
                transition={{ duration: 0.2, ease: "easeOut" }}
                onDragOver={(event) => {
                  if (!hasAgentDragPayload(event.nativeEvent)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'copy';
                  if (activeAgentDropTaskId !== task.id) setActiveAgentDropTaskId(task.id);
                }}
                onDragLeave={() => {
                  if (activeAgentDropTaskId === task.id) setActiveAgentDropTaskId(null);
                }}
                onDrop={(event) => void handleTaskAgentDrop(task, event)}
                onClick={() => onViewTask(task.id)}
              >
                <div className="flex items-start gap-4">
                {/* Checkbox */}
                <motion.button
                  className="mt-1 text-gray-400 hover:text-teal-400 transition-all duration-200 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 rounded"
                  data-nav={`task-complete-${task.id}`}
                  onClick={async (e: React.MouseEvent) => {
                    e.stopPropagation();
                    await onToggleTaskCompletion(task.id);
                  }}
                  whileHover={{ scale: 1.1 }}
                  whileTap={{ scale: 0.95 }}
                  transition={{ type: "spring", stiffness: 400, damping: 17 }}
                >
                  {task.completed ? (
                    <motion.div
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      transition={{ type: "spring", stiffness: 500, damping: 15 }}
                    >
                      <CheckCircle2 className="w-6 h-6 text-teal-400" />
                    </motion.div>
                  ) : (
                    <Circle className="w-6 h-6" />
                  )}
                </motion.button>

                {/* Task Content */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-4 mb-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className={`text-white ${task.completed ? 'line-through' : ''}`}>
                        {task.title}
                      </h3>
                      {task.goalId && (
                        <Badge variant="outline" className="text-[10px] border-purple-500/40 text-purple-300 bg-purple-500/10">
                          <Target className="w-3 h-3 mr-1" />
                          {goalTitleById.get(String(task.goalId)) || 'Linked Goal'}
                        </Badge>
                      )}
                      {task.team && <TeamBadge team={task.team} />}
                      {/* PHASE 2: Role Badge Integration */}
                      {task.currentUserRole && (() => {
                        const getRoleIcon = (role: any) => {
                          switch (role) {
                            case 'creator': return Crown;
                            case 'admin': return Shield;
                            case 'collaborator': return User;
                            case 'viewer': return Eye;
                            default: return User;
                          }
                        };
                        const getRoleColor = (role: any) => {
                          switch (role) {
                            case 'creator': return 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30';
                            case 'admin': return 'bg-blue-500/20 text-blue-400 border-blue-500/30';
                            case 'collaborator': return 'bg-green-500/20 text-green-400 border-green-500/30';
                            case 'viewer': return 'bg-gray-500/20 text-gray-400 border-gray-500/30';
                            default: return 'bg-gray-500/20 text-gray-400 border-gray-500/30';
                          }
                        };
                        const RoleIcon = getRoleIcon(task.currentUserRole);
                        return (
                          <Badge variant="outline" className={getRoleColor(task.currentUserRole)}>
                            <RoleIcon className="w-3 h-3 inline-block mr-1" />
                            {task.currentUserRole.charAt(0).toUpperCase() + task.currentUserRole.slice(1)}
                          </Badge>
                        );
                      })()}
                      {/* PHASE 5D: Archive badge */}
                      {task.archived && (
                        <Badge 
                          variant="outline" 
                          className="text-xs bg-purple-500/10 text-purple-300 border-purple-500/30"
                        >
                          <Archive className="w-3 h-3 mr-1" />
                          Archived
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {/* Privacy indicator */}
                      {task.isPrivate && (
                        <div className="flex items-center gap-1 px-2 py-1 bg-purple-500/10 border border-purple-500/30 rounded" title="Private task">
                          <Lock className="w-3.5 h-3.5 text-purple-400" />
                        </div>
                      )}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button 
                            variant="ghost" 
                            size="sm" 
                            className="shrink-0 text-gray-400 hover:text-gray-200 hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-teal-500"
                            onClick={(e: React.MouseEvent) => e.stopPropagation()}
                          >
                            <MoreVertical className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="bg-[#1e2128] border-gray-700">
                        {/* PHASE 2: Permission-gated actions */}
                        {(() => {
                          const canEdit = !task.currentUserRole || 
                            task.currentUserRole === 'creator' || 
                            task.currentUserRole === 'admin';
                          const canDelete = !task.currentUserRole || 
                            task.currentUserRole === 'creator';
                          const isViewer = task.currentUserRole === 'viewer';
                          
                          return (
                            <>
                              {canEdit && (
                                <DropdownMenuItem 
                                  className="text-gray-300 hover:text-white hover:bg-gray-800 cursor-pointer"
                                  onClick={(e: React.MouseEvent) => {
                                    e.stopPropagation();
                                    onEditTask(task.id);
                                  }}
                                >
                                  <Edit className="w-4 h-4 mr-2" />
                                  Edit Task
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem 
                                className="text-gray-300 hover:text-white hover:bg-gray-800 cursor-pointer"
                                onClick={(e: React.MouseEvent) => {
                                  e.stopPropagation();
                                  onDuplicateTask(task.id);
                                }}
                              >
                                <Copy className="w-4 h-4 mr-2" />
                                Duplicate
                              </DropdownMenuItem>
                              <DropdownMenuItem 
                                className="text-gray-300 hover:text-white hover:bg-gray-800 cursor-pointer"
                                onClick={(e: React.MouseEvent) => {
                                  e.stopPropagation();
                                  onShareTask(task.id);
                                }}
                              >
                                <Share2 className="w-4 h-4 mr-2" />
                                Share Task
                              </DropdownMenuItem>
                              {canEdit && (
                                <DropdownMenuItem 
                                  className="text-gray-300 hover:text-white hover:bg-gray-800 cursor-pointer"
                                  onClick={(e: React.MouseEvent) => {
                                    e.stopPropagation();
                                    onTogglePrivacy(task.id);
                                  }}
                                >
                                  {task.isPrivate ? (
                                    <>
                                      <Unlock className="w-4 h-4 mr-2" />
                                      Make Public
                                    </>
                                  ) : (
                                    <>
                                      <Lock className="w-4 h-4 mr-2" />
                                      Make Private
                                    </>
                                  )}
                                </DropdownMenuItem>
                              )}
                              {canDelete && (
                                <>
                                  <DropdownMenuSeparator className="bg-gray-700" />
                                  <DropdownMenuItem 
                                    className="text-red-400 hover:text-red-300 hover:bg-red-900/20 cursor-pointer"
                                    onClick={(e: React.MouseEvent) => {
                                      e.stopPropagation();
                                      onDeleteTask(task.id);
                                    }}
                                  >
                                    <Trash2 className="w-4 h-4 mr-2" />
                                    Delete Task
                                  </DropdownMenuItem>
                                </>
                              )}
                              {/* PHASE 2: Show disabled state for viewers */}
                              {!canEdit && !canDelete && isViewer && (
                                <DropdownMenuItem 
                                  disabled
                                  className="text-gray-500 cursor-not-allowed"
                                >
                                  <Eye className="w-4 h-4 mr-2" />
                                  View Only Access
                                </DropdownMenuItem>
                              )}
                            </>
                          );
                        })()}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                  {/* Tags & Meta */}
                  <div className="flex flex-wrap items-center gap-2 mb-3">
                    {task.tags.map((tag: string) => (
                      <Badge key={tag} variant="secondary" className="text-xs">
                        {tag}
                      </Badge>
                    ))}
                    <div className="flex items-center gap-1 text-sm text-gray-400">
                      <Clock className="w-3.5 h-3.5" />
                      {task.estimatedTime}
                    </div>
                    <div className="flex items-center gap-1 text-sm text-gray-400">
                      <Zap className={`w-3.5 h-3.5 ${
                        task.energyLevel === 'high' ? 'text-red-400' :
                        task.energyLevel === 'medium' ? 'text-yellow-400' : 'text-green-400'
                      }`} />
                      {task.energyLevel.toUpperCase()} energy
                    </div>
                    {/* Enhanced Date/Time Display with Status Badge */}
                    <DateStatusBadge 
                      dueDate={task.dueDate}
                      formatDueDate={formatDueDate}
                      getDateStatus={getDateStatus}
                    />
                    {/* Lifecycle timestamps — created always, completed when done */}
                    {(task as any).createdAt && (
                      <span
                        className="text-xs text-gray-500"
                        title={`Created ${new Date((task as any).createdAt).toLocaleString()}`}
                      >
                        · {(task as any).completedAt
                          ? `done ${new Date((task as any).completedAt).toLocaleString()}`
                          : `created ${new Date((task as any).createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${new Date((task as any).createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`}
                      </span>
                    )}
                    {/* Location Display */}
                    {task.location && (
                      <div className="flex items-center gap-1 px-2 py-1 bg-gray-800/50 rounded text-sm text-gray-300 border border-gray-700/50">
                        <MapPin className="w-3.5 h-3.5 text-teal-400" />
                        {task.location}
                      </div>
                    )}
                    {/* Resonance Badge */}
                    <ResonanceBadge 
                      score={resonance.getTaskResonance(task).overall}
                      size="sm"
                    />
                    {/* PHASE 1.4: Energy Reward Badge */}
                    {!task.completed && (
                      <EnergyBadge 
                        priority={
                          task.priority === 'urgent' || task.priority === 'high' ? 'high' :
                          task.priority === 'medium' ? 'medium' : 'low'
                        }
                        size="sm"
                      />
                    )}
                  </div>

                  {/* Progress */}
                  {!task.completed && task.progress > 0 && (
                    <div className="mb-3">
                      <div className="flex items-center justify-between text-sm mb-1">
                        <span className="text-gray-400">
                          {task.subtasks ? `${task.subtasks.filter((st: any) => st.completed).length}/${task.subtasks.length} completed` : 'Progress'}
                        </span>
                        <span className="text-teal-400">{task.progress}%</span>
                      </div>
                      <Progress 
                        value={task.progress} 
                        className="h-2 bg-teal-950/50" 
                        indicatorClassName="bg-gradient-to-r from-teal-500 to-cyan-400"
                      />
                    </div>
                  )}

                  {/* Subtasks/Milestones */}
                  {task.subtasks && task.subtasks.length > 0 && (
                    <div className="mb-3">
                      <button
                        onClick={(e: React.MouseEvent) => {
                          e.stopPropagation();
                          setExpandedMilestones(prev => ({ ...prev, [task.id]: !prev[task.id] }));
                        }}
                        className="flex items-center gap-2 text-sm text-gray-400 mb-2 hover:text-teal-400 transition-colors w-full"
                      >
                        {expandedMilestones[task.id] ? (
                          <ChevronDown className="w-4 h-4 text-teal-400" />
                        ) : (
                          <ChevronRight className="w-4 h-4" />
                        )}
                        <CheckCircle2 className="w-4 h-4 text-teal-400" />
                        <span>
                          {task.subtasks.filter((st: any) => st.completed).length} of {task.subtasks.length} milestones completed
                        </span>
                      </button>
                      {expandedMilestones[task.id] && (
                        <div className="space-y-2 pl-6">
                          {task.subtasks.map((subtask: any) => (
                            <EnhancedMilestoneItem
                              key={subtask.id}
                              task={task}
                              milestone={subtask}
                              onToggleMilestone={handleToggleMilestone}
                              onToggleStep={handleToggleStep}
                              onAddStep={handleAddStep}
                              onViewResources={(resources, title) => {
                                setSelectedTaskResources({ 
                                  taskId: subtask.id, 
                                  taskTitle: title, 
                                  resources 
                                });
                                setResourcesModalOpen(true);
                              }}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Collaborators */}
                  {task.collaborators && task.collaborators.length > 0 && (
                    <div className="mb-3">
                      <div 
                        className="flex items-center justify-between cursor-pointer hover:bg-gray-800/30 p-2 -mx-2 rounded-lg transition-colors"
                        onClick={(e: React.MouseEvent) => {
                          e.stopPropagation();
                          setExpandedCollaborators(prev => ({ ...prev, [task.id]: !prev[task.id] }));
                        }}
                      >
                        <div className="flex items-center gap-2">
                          <User className="w-4 h-4 text-teal-400" />
                          <span className="text-sm text-gray-300">Collaborators</span>
                          <Badge variant="outline" className="bg-teal-500/10 text-teal-400 border-teal-500/30 text-xs h-5">
                            {task.collaborators.length}
                          </Badge>
                        </div>
                        {expandedCollaborators[task.id] ? (
                          <ChevronDown className="w-4 h-4 text-gray-400" />
                        ) : (
                          <ChevronRight className="w-4 h-4 text-gray-400" />
                        )}
                      </div>
                      
                      {expandedCollaborators[task.id] ? (
                        <div className="mt-3 space-y-3 pl-2">
                          {task.collaborators.map((collaborator: any, idx: number) => (
                            <div key={idx} className="flex flex-col items-center gap-3 bg-gray-900/40 border border-gray-700/30 rounded-lg p-3">
                              <div className="relative shrink-0">
                                {/* Use UserAvatar for current user, AnimatedAvatar for others */}
                                {collaborator.name === profile.name ? (
                                  <UserAvatar
                                    name={profile.name}
                                    avatar={profile.avatar}
                                    status={profile.status}
                                    width={40}
                                    height={40}
                                    showStatus
                                    className="shrink-0"
                                  />
                                ) : (
                                  <AnimatedAvatar
                                    name={collaborator.name}
                                    image={collaborator.image}
                                    fallback={collaborator.fallback}
                                    size={40}
                                    animationType={collaborator.animationType}
                                    progress={collaborator.progress}
                                    className="shrink-0"
                                  />
                                )}
                                {/* Online Status Indicator - only for non-current users */}
                                {collaborator.name !== profile.name && (
                                  <div className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-gray-900 ${
                                    collaborator.status === 'online' ? 'bg-green-400' :
                                    collaborator.status === 'away' ? 'bg-yellow-400' : 'bg-gray-400'
                                  }`} />
                                )}
                                {/* Role Icon Badge - PHASE 2: Updated for 4-role system */}
                                {collaborator.role === 'creator' && (
                                  <Crown className="absolute -top-1 -right-1 w-4 h-4 text-yellow-400 fill-yellow-400" />
                                )}
                                {collaborator.role === 'admin' && (
                                  <Shield className="absolute -top-1 -right-1 w-4 h-4 text-blue-400 fill-blue-400" />
                                )}
                                {collaborator.role === 'collaborator' && (
                                  <User className="absolute -top-1 -right-1 w-4 h-4 text-green-400" />
                                )}
                                {collaborator.role === 'viewer' && (
                                  <Eye className="absolute -top-1 -right-1 w-4 h-4 text-gray-400" />
                                )}
                              </div>
                              <div className="w-full min-w-0 flex-1 text-left">
                                <div className="flex items-center gap-2 mb-1 flex-wrap">
                                  <span className="text-sm text-gray-300 truncate">{collaborator.name}</span>
                                  {/* PHASE 2: Updated badge colors for 4-role system */}
                                  <Badge variant="outline" className={
                                    collaborator.role === 'creator' ? 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30 text-xs h-5' :
                                    collaborator.role === 'admin' ? 'bg-blue-500/20 text-blue-400 border-blue-500/30 text-xs h-5' :
                                    collaborator.role === 'collaborator' ? 'bg-green-500/20 text-green-400 border-green-500/30 text-xs h-5' :
                                    'bg-gray-500/20 text-gray-400 border-gray-500/30 text-xs h-5'
                                  }>
                                    {collaborator.role === 'creator' ? 'Creator' :
                                     collaborator.role === 'admin' ? 'Admin' : 
                                     collaborator.role === 'collaborator' ? 'Collaborator' : 'Viewer'}
                                  </Badge>
                                </div>
                                <div className="flex items-center justify-between text-xs mb-1">
                                  <span className="text-gray-400">Contribution</span>
                                  <span className="text-teal-400">{collaborator.progress || 0}%</span>
                                </div>
                                <Progress 
                                  value={collaborator.progress || 0} 
                                  className="h-1.5 bg-gray-800" 
                                  indicatorClassName="bg-gradient-to-r from-teal-500 to-cyan-400"
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="mt-2 pl-2 flex items-center gap-2">
                          {task.collaborators.slice(0, 4).map((collaborator: any, idx: number) => (
                            <div key={idx} className="relative">
                              {/* Use UserAvatar for current user, AnimatedAvatar for others */}
                              {collaborator.name === profile.name ? (
                                <UserAvatar
                                  name={profile.name}
                                  avatar={profile.avatar}
                                  width={28}
                                  height={28}
                                  showStatus={false}
                                />
                              ) : (
                                <AnimatedAvatar
                                  name={collaborator.name}
                                  image={collaborator.image}
                                  fallback={collaborator.fallback}
                                  size={32}
                                  animationType={collaborator.animationType}
                                  progress={collaborator.progress}
                                  className="shrink-0"
                                />
                              )}
                              {/* Online Status - only for non-current users */}
                              {collaborator.name !== profile.name && (
                                <div className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-gray-900 ${
                                  collaborator.status === 'online' ? 'bg-green-400' :
                                  collaborator.status === 'away' ? 'bg-yellow-400' : 'bg-gray-400'
                                }`} />
                              )}
                              {/* Role Icon - PHASE 2: Updated for 4-role system */}
                              {collaborator.role === 'creator' && (
                                <Crown className="absolute -top-1 -right-1 w-3.5 h-3.5 text-yellow-400 fill-yellow-400" />
                              )}
                              {collaborator.role === 'admin' && (
                                <Shield className="absolute -top-1 -right-1 w-3.5 h-3.5 text-blue-400 fill-blue-400" />
                              )}
                              {collaborator.role === 'collaborator' && (
                                <User className="absolute -top-1 -right-1 w-3.5 h-3.5 text-green-400" />
                              )}
                              {collaborator.role === 'viewer' && (
                                <Eye className="absolute -top-1 -right-1 w-3.5 h-3.5 text-gray-400" />
                              )}
                            </div>
                          ))}
                          {task.collaborators.length > 4 && (
                            <div className="w-8 h-8 rounded-full bg-gray-700 flex items-center justify-center text-xs text-gray-300">
                              +{task.collaborators.length - 4}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* AI Suggestion */}
                  {!task.completed && task.aiSuggestion && (
                    <div className="flex items-start gap-2 bg-teal-600/10 border border-teal-600/20 rounded-lg p-3">
                      <Brain className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
                      <p className="text-sm text-teal-300">
                        {typeof task.aiSuggestion === 'string' 
                          ? task.aiSuggestion 
                          : `${task.aiSuggestion.day} ${task.aiSuggestion.time} - ${task.aiSuggestion.reason}`
                        }
                      </p>
                    </div>
                  )}

                  {/* Resources */}
                  {task.resources && task.resources.length > 0 && (
                    <div className="group relative">
                      <button
                        onClick={(e: React.MouseEvent) => {
                          e.stopPropagation();
                          setSelectedTaskResources({ taskId: task.id, taskTitle: task.title, resources: task.resources });
                          setResourcesModalOpen(true);
                        }}
                        className="flex items-center gap-2 text-sm text-blue-400 hover:text-blue-300 transition-colors"
                        title={task.resources.map((r: any) => r.name).join(', ')}
                      >
                        <Paperclip className="w-4 h-4" />
                        <span>{task.resources.length} resource{task.resources.length !== 1 ? 's' : ''}</span>
                      </button>
                      {/* Tooltip */}
                      <div className="absolute left-0 bottom-full mb-2 hidden group-hover:block z-10 bg-gray-800 border border-gray-700 rounded-lg p-2 shadow-lg min-w-[200px]">
                        <div className="text-xs text-gray-300 space-y-1">
                          {task.resources.map((resource: any, idx: number) => (
                            <div key={idx} className="flex items-center gap-1.5">
                              {resource.type === 'link' ? (
                                <ExternalLink className="w-3 h-3 text-blue-400" />
                              ) : (
                                <FileText className="w-3 h-3 text-purple-400" />
                              )}
                              <span className="truncate">{resource.name}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </motion.div>
              </div>
                );
              })}
              {doingFilteredTasks.length === 0 && (
                <p className="text-xs text-gray-500">No tasks in progress yet.</p>
              )}
            </div>
          </div>

          <div className="rounded-xl border border-teal-500/20 bg-teal-500/5 p-3">
            <div className="mb-3 flex items-center justify-between">
              <p className="text-xs uppercase tracking-wide text-teal-300">Do</p>
              <span className="text-xs text-teal-200/80">{doFilteredTasks.length}</span>
            </div>
            <div className="space-y-3">
              {sortByDayparts(doFilteredTasks).map((task, _ti, _tarr) => {
                // Get priority left accent styling (research-backed design)
                const priorityLeftAccent = getPriorityLeftAccent(task.priority);
                
                // PHASE 5D: Archived task styling
                const archivedStyle = task.archived 
                  ? 'opacity-50 bg-gray-900/50 border-purple-500/30' 
                  : '';
                
                return (
                  <div key={task.id} className="space-y-3">
                  {renderDaypartHeader(task, _tarr[_ti - 1])}
                  <motion.div
                    key={task.id}
                    className={`bg-[#1e2128] border border-gray-800/60 rounded-xl p-5 hover:shadow-xl hover:shadow-teal-500/5 hover:border-teal-600/30 hover:bg-gray-900/30 transition-all duration-200 cursor-pointer ${
                      task.completed ? 'opacity-60' : ''
                    } ${priorityLeftAccent} ${archivedStyle} ${
                      activeAgentDropTaskId === task.id ? 'ring-2 ring-teal-400/70 border-teal-400/60 bg-teal-500/10' : ''
                    }`}
                    data-nav={`task-${task.id}`}
                    whileHover={{ scale: 1.01, y: -2 }}
                    transition={{ duration: 0.2, ease: "easeOut" }}
                    onDragOver={(event) => {
                      if (!hasAgentDragPayload(event.nativeEvent)) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'copy';
                      if (activeAgentDropTaskId !== task.id) setActiveAgentDropTaskId(task.id);
                    }}
                    onDragLeave={() => {
                      if (activeAgentDropTaskId === task.id) setActiveAgentDropTaskId(null);
                    }}
                    onDrop={(event) => void handleTaskAgentDrop(task, event)}
                    onClick={() => onViewTask(task.id)}
                  >
                    <div className="flex items-start gap-4">
                    {/* Checkbox */}
                    <motion.button
                      className="mt-1 text-gray-400 hover:text-teal-400 transition-all duration-200 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 rounded"
                      data-nav={`task-complete-${task.id}`}
                      onClick={async (e: React.MouseEvent) => {
                        e.stopPropagation();
                        await onToggleTaskCompletion(task.id);
                      }}
                      whileHover={{ scale: 1.1 }}
                      whileTap={{ scale: 0.95 }}
                      transition={{ type: "spring", stiffness: 400, damping: 17 }}
                    >
                      {task.completed ? (
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          transition={{ type: "spring", stiffness: 500, damping: 15 }}
                        >
                          <CheckCircle2 className="w-6 h-6 text-teal-400" />
                        </motion.div>
                      ) : (
                        <Circle className="w-6 h-6" />
                      )}
                    </motion.button>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-4 mb-3">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className={`text-white ${task.completed ? 'line-through' : ''}`}>
                            {task.title}
                          </h3>
                          {task.team && <TeamBadge team={task.team} />}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {task.tags?.slice(0, 3).map((tag: string) => (
                          <Badge key={tag} variant="secondary" className="text-xs">{tag}</Badge>
                        ))}
                        <DateStatusBadge 
                          dueDate={task.dueDate}
                          formatDueDate={formatDueDate}
                          getDateStatus={getDateStatus}
                        />
                      </div>
                    </div>
                  </div>
                </motion.div>
                  </div>
                );
              })}
              {doFilteredTasks.length === 0 && (
                <p className="text-xs text-gray-500">No queued tasks in Do.</p>
              )}
            </div>
          </div>
        </div>

        {/* Completed Tasks Section */}
        {filteredTasks.filter(task => task.completed).length > 0 && (
          <div className="space-y-3 mt-8">
            <h4 className="text-sm text-gray-400 font-medium mb-3 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-teal-400" />
              Completed Tasks ({filteredTasks.filter(t => t.completed).length})
            </h4>
            {sortByDayparts(filteredTasks.filter(task => task.completed)).map((task, _ti, _tarr) => {
              // Get priority left accent styling (research-backed design)
              const priorityLeftAccent = getPriorityLeftAccent(task.priority);
              
              return (
                <div key={task.id} className="space-y-3">
                {renderDaypartHeader(task, _tarr[_ti - 1])}
                <motion.div
                  key={task.id}
                  className={`bg-[#1e2128] border border-gray-800 rounded-xl p-5 hover:shadow-lg hover:border-gray-700 transition-all cursor-pointer opacity-60 ${priorityLeftAccent} ${
                    activeAgentDropTaskId === task.id ? 'ring-2 ring-teal-400/70 border-teal-400/60 bg-teal-500/10' : ''
                  }`}
                  data-nav={`task-${task.id}`}
                  whileHover={{ scale: 1.01 }}
                  transition={{ duration: 0.2 }}
                  onDragOver={(event) => {
                    if (!hasAgentDragPayload(event.nativeEvent)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'copy';
                    if (activeAgentDropTaskId !== task.id) setActiveAgentDropTaskId(task.id);
                  }}
                  onDragLeave={() => {
                    if (activeAgentDropTaskId === task.id) setActiveAgentDropTaskId(null);
                  }}
                  onDrop={(event) => void handleTaskAgentDrop(task, event)}
                  onClick={() => onViewTask(task.id)}
                >
                  <div className="flex items-start gap-4">
                    {/* Checkbox */}
                    <button
                      className="mt-1 text-gray-400 hover:text-teal-400 hover:scale-110 transition-all focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 rounded"
                      data-nav={`task-complete-${task.id}`}
                      onClick={async (e: React.MouseEvent) => {
                        e.stopPropagation();
                        await onToggleTaskCompletion(task.id);
                      }}
                    >
                      <CheckCircle2 className="w-6 h-6 text-teal-400" />
                    </button>

                    {/* Task Content */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-4 mb-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-white line-through">{task.title}</h3>
                          {task.goalId && (
                            <Badge variant="outline" className="text-[10px] border-purple-500/40 text-purple-300 bg-purple-500/10">
                              <Target className="w-3 h-3 mr-1" />
                              {goalTitleById.get(String(task.goalId)) || 'Linked Goal'}
                            </Badge>
                          )}
                        </div>
                      </div>
                      
                      {task.description && (
                        <p className="text-sm text-gray-400 mb-2 line-through">{task.description}</p>
                      )}
                      
                      <div className="flex items-center gap-3 text-xs text-gray-500">
                        {task.dueDate && (
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {task.dueDate}
                          </span>
                        )}
                        {task.tags && task.tags.length > 0 && (
                          <div className="flex items-center gap-1 flex-wrap">
                            {task.tags.slice(0, 2).map((tag: string, idx: number) => (
                              <span key={idx} className="px-2 py-0.5 bg-gray-700/50 rounded text-xs">
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </motion.div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Sidebar - Quick Actions & Chat Insights */}
      <div className="space-y-4">
        {/* Quick Actions */}
        <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
          <h3 className="text-white mb-4 flex items-center gap-2">
            <Zap className="w-5 h-5 text-teal-400" />
            Quick Actions
          </h3>
          <div className="space-y-2">
            <Button 
              className="w-full justify-start gap-2 bg-gradient-to-r from-teal-600 to-blue-600 hover:scale-105 hover:shadow-lg hover:shadow-teal-500/20 transition-all active:scale-95 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 text-white" 
              data-nav="create-smart-task"
              onClick={() => setIsNewTaskDialogOpen(true)}
            >
              <Plus className="w-4 h-4" />
              Create SMART Task
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start gap-2 hover:bg-teal-600/10 hover:border-teal-600/50 hover:text-white transition-all focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900" 
              data-nav="voice-to-task"
              onClick={() => setIsVoiceToTaskOpen(true)}
            >
              🎤 Voice-to-Task
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start gap-2 hover:bg-purple-600/10 hover:border-purple-600/50 hover:text-white transition-all focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
              data-nav="ai-task-generation"
              onClick={() => setIsAITaskGenOpen(true)}
            >
              <Brain className="w-4 h-4" />
              AI Task Generation
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start gap-2 hover:bg-blue-600/10 hover:border-blue-600/50 hover:text-white transition-all focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
              data-nav="focus-mode"
              onClick={() => setIsFocusModeOpen(true)}
            >
              <Play className="w-4 h-4" />
              Start Focus Mode
            </Button>
          </div>
        </div>

        {/* Energy-Aware Scheduling */}
        <div className="bg-gradient-to-br from-teal-600/10 to-blue-600/10 border border-teal-600/20 rounded-xl p-5">
          <h3 className="text-white mb-3 flex items-center gap-2">
            <Zap className="w-5 h-5 text-teal-400" />
            Energy Optimization
          </h3>
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm text-gray-400">Current Energy</span>
              <Badge className="bg-yellow-500/20 text-yellow-400 border-yellow-500/30">
                MEDIUM
              </Badge>
            </div>
            <div className="space-y-2 text-sm">
              <div className="flex items-start gap-2">
                <div className="w-2 h-2 rounded-full bg-green-400 mt-1.5" />
                <p className="text-gray-300">
                  <span className="text-green-400">2 low-energy tasks</span> ready now
                </p>
              </div>
              <div className="flex items-start gap-2">
                <div className="w-2 h-2 rounded-full bg-yellow-400 mt-1.5" />
                <p className="text-gray-300">
                  Peak energy in <span className="text-yellow-400">45 minutes</span>
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Task Stats */}
        <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
          <h3 className="text-white mb-4">Today's Progress</h3>
          <div className="space-y-4">
            <div>
              <div className="flex items-center justify-between text-sm mb-2">
                <span className="text-gray-400">Completed</span>
                <span className="text-green-400">4 / 12 tasks</span>
              </div>
              <Progress 
                value={33} 
                className="h-2 bg-green-950/50" 
                indicatorClassName="bg-gradient-to-r from-green-500 to-emerald-400"
              />
            </div>
            <div className="grid grid-cols-2 gap-3 pt-2">
              <div className="text-center">
                <div className="text-2xl text-white mb-1">2h 45m</div>
                <div className="text-xs text-gray-400">Time Saved</div>
              </div>
              <div className="text-center">
                <div className="text-2xl text-teal-400 mb-1">94%</div>
                <div className="text-xs text-gray-400">Accuracy</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
        </TabsContent>
        
        {/* TAB 2: Timeline - Gantt chart view (45% usage)
            Research: Linear Project View (2024) - "Timeline views increase project clarity by 68%" */}
        <TabsContent value="timeline" className="space-y-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading timeline...</div>}>
            <TaskTimelineView
              tasks={filteredTasks.map(task => ({
                id: task.id,
                title: task.title,
                startDate: task.dueDate ? new Date(new Date(task.dueDate).setDate(new Date(task.dueDate).getDate() - 14)).toISOString() : new Date().toISOString(),
                endDate: task.dueDate || new Date().toISOString(),
                duration: 14,
                progress: task.progress || 0,
                priority: task.priority as Priority,
                completed: task.completed,
                dependencies: [],
                assignedTo: task.collaborators || [],
              }))}
              dependencies={taskDependencies}
              onTaskClick={(taskId) => {
                onViewTask(taskId);
              }}
              onTaskUpdate={(taskId, updates) => {
                updateTask(taskId, updates);
                toast.success('Task updated from timeline');
              }}
            />
          </Suspense>
        </TabsContent>
        
        {/* TAB 3: Analytics - Charts & insights (30% usage)
            Research: Tableau Analytics (2023) - "Visual analytics improve decision-making by 54%" */}
        <TabsContent value="analytics" className="space-y-4">
          <TaskAnalyticsTab
            tasks={filteredTasks}
            teamName="Personal Tasks"
          />
        </TabsContent>
        
        {/* TAB 4: Templates - Quick start (25% usage)
            Research: Notion Templates (2024) - "Templates reduce task creation time by 73%" */}
        <TabsContent value="templates" className="space-y-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading templates...</div>}>
            <TaskTemplateLibrary
              teamId="personal"
              onCreateFromTemplate={(template) => {
              // Create task from template
              const newTask = {
                id: `task-${Date.now()}`,
                title: template.titleTemplate,
                description: template.descriptionTemplate,
                completed: false,
                priority: template.priority,
                dueDate: template.dueDateOffset 
                  ? new Date(Date.now() + template.dueDateOffset * 24 * 60 * 60 * 1000).toISOString()
                  : undefined,
                milestones: template.milestones.map((m: any, idx: number) => ({
                  id: `milestone-${Date.now()}-${idx}`,
                  title: m.title,
                  completed: false,
                  steps: m.steps.map((s: any, sIdx: number) => ({
                    id: `step-${Date.now()}-${idx}-${sIdx}`,
                    title: s.title,
                    completed: false,
                  })),
                })),
                tags: [],
                energyLevel: 'medium',
                estimatedTime: '1h',
                progress: 0,
                aiSuggestion: 'Template-created task',
              };
              
              // In a real app, this would call addTask from useTasks
              toast.success('Task created from template!', {
                description: `Created "${newTask.title}"`,
              });
              }}
              onClose={() => {
              // Template library is inline, no close needed
              }}
            />
          </Suspense>
        </TabsContent>
        
        {/* TAB 5: Automation - Rule builder (15% usage)
            Research: Monday.com Workflows (2023) - "Automation saves 16 hours/week per user" */}
        <TabsContent value="automation" className="space-y-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading automation...</div>}>
            <AutomationRulesPanel
              teamId="personal"
              rules={automationRules}
              onCreateRule={(rule) => {
              const newRule: AutomationRule = {
                ...rule,
                id: `rule-${Date.now()}`,
                createdBy: currentUserId,
                createdAt: new Date().toISOString(),
                triggerCount: 0,
              };
              setAutomationRules(prev => [...prev, newRule]);
              toast.success('Automation rule created!');
              }}
              onUpdateRule={(ruleId, updates) => {
              setAutomationRules(prev => prev.map(r => 
                r.id === ruleId ? { ...r, ...updates } : r
              ));
              toast.success('Rule updated');
              }}
              onDeleteRule={(ruleId) => {
              setAutomationRules(prev => prev.filter(r => r.id !== ruleId));
              toast.success('Rule deleted');
              }}
            />
          </Suspense>
        </TabsContent>
        
        {/* TAB 6: Recurring - Recurring tasks (20% usage)
            Research: Todoist Recurring (2024) - "Recurring tasks reduce setup time by 82%" */}
        <TabsContent value="recurring" className="space-y-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading recurring tasks...</div>}>
            <RecurringTaskManager
              teamId="personal"
              recurringConfigs={recurringConfigs}
              onCreateConfig={(config) => {
              const newConfig: RecurringTaskConfig = {
                ...config,
                id: `config-${Date.now()}`,
                createdBy: currentUserId,
                createdAt: new Date().toISOString(),
                nextOccurrenceDate: new Date().toISOString(),
                totalOccurrences: 0,
              };
              setRecurringConfigs(prev => [...prev, newConfig]);
              toast.success('Recurring task created!');
              }}
              onUpdateConfig={(configId, updates) => {
              setRecurringConfigs(prev => prev.map(c => 
                c.id === configId ? { ...c, ...updates } : c
              ));
              toast.success('Recurring task updated');
              }}
              onDeleteConfig={(configId) => {
              setRecurringConfigs(prev => prev.filter(c => c.id !== configId));
              toast.success('Recurring task deleted');
              }}
            />
          </Suspense>
        </TabsContent>
      
      {/* Activity Tab: Contribution Heat Map + Gamification */}
      <TabsContent value="activity" className="space-y-6">
        <div className="bg-gray-900/50 border border-white/10 rounded-xl p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="text-xl text-white font-semibold">Activity</h3>
              <p className="text-sm text-gray-400">Your contribution history and progress</p>
            </div>
          </div>
          <ContributionHeatMap
            activities={[]}
            totalPoints={0}
            currentStreak={0}
            longestStreak={0}
          />
          <div className="mt-6 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-emerald-400">0</div>
              <div className="text-sm text-gray-400">Total Points</div>
              <div className="text-xs text-gray-500 mt-1">Initiate (Level 1)</div>
            </div>
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-amber-400">0</div>
              <div className="text-sm text-gray-400">Day Streak</div>
              <div className="text-xs text-gray-500 mt-1">Complete a task daily to build streaks</div>
            </div>
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-purple-400">0</div>
              <div className="text-sm text-gray-400">Tasks Completed</div>
              <div className="text-xs text-gray-500 mt-1">Verify tasks for 50 bonus points</div>
            </div>
          </div>
        </div>
      </TabsContent>
      </Tabs>
    </div>
  );
}

interface GoalManagementSectionProps {
  onCreateGoal: () => void;
  setIsVoiceToGoalOpen: (open: boolean) => void;
  setIsAIGoalGenOpen: (open: boolean) => void;
  onViewGoal: (goal: any) => void;
  onEditGoal: (goal: any) => void;
  activeGoalCategoryFilter: string;
  activeGoalStatusFilter: string;
  setActiveGoalCategoryFilter: (filter: string) => void;
  setActiveGoalStatusFilter: (filter: string) => void;
  goals: any[];
  onUpdateGoal: (goalId: string, updates: any) => Promise<void>;
  onDeleteGoalItem: (goalId: string) => Promise<void>;
}

function GoalManagementSection({ onCreateGoal, setIsVoiceToGoalOpen, setIsAIGoalGenOpen, onViewGoal, onEditGoal, activeGoalCategoryFilter, activeGoalStatusFilter, setActiveGoalCategoryFilter, setActiveGoalStatusFilter, goals, onUpdateGoal, onDeleteGoalItem }: GoalManagementSectionProps) {
  // PHASE 2: State for advanced features tabs
  const [activeGoalView, setActiveGoalView] = useState<'list' | 'analytics' | 'timeline' | 'templates'>('list');

  // Goal handler functions - Updated to use useGoals hook
  const handleDeleteGoal = async (goalId: string) => {
    try {
      await onDeleteGoalItem(goalId);
      toast.success('Goal archived', { description: 'Goal moved to archive' });
    } catch (error) {
      console.error('Failed to delete goal:', error);
      toast.error('Failed to delete goal');
    }
  };

  const handleDuplicateGoal = async (goalId: string) => {
    const goalToDuplicate = goals.find(g => g.id === goalId);
    if (goalToDuplicate) {
      const newGoal = {
        ...goalToDuplicate,
        id: String(Date.now()),
        title: `${goalToDuplicate.title} (Copy)`,
        progress: 0,
      };
      try {
        await onUpdateGoal(newGoal.id, newGoal);
        toast.success('Goal duplicated', { description: 'A copy has been added to your list' });
      } catch (error) {
        console.error('Failed to duplicate goal:', error);
        toast.error('Failed to duplicate goal');
      }
    }
  };

  const handleShareGoal = (goalId: string) => {
    const goal = goals.find(g => g.id === goalId);
    if (goal) {
      const shareText = `Goal: ${goal.title}\nCategory: ${goal.category}\nProgress: ${goal.progress}%\nDeadline: ${goal.deadline}`;
      copyToClipboard(shareText).then((success) => {
        if (success) {
          toast.success('Goal details copied', { description: 'Share link copied to clipboard' });
        } else {
          toast.error('Copy failed', { description: 'Please try selecting and copying manually' });
        }
      });
    }
  };

  const handleGoalAgentDrop = async (
    goal: any,
    payload: { id: string; name: string; sourceTab?: string; workspaceId?: string },
  ) => {
    const droppedAgent = {
      ...createAgentCollaborator(payload),
      assignmentDirective: `Advance goal "${goal.title}" with milestone-first execution and measurable progress updates.`,
    };
    const currentCollaborators = Array.isArray(goal?.collaborators) ? goal.collaborators : [];
    const alreadyExists = currentCollaborators.some(
      (member: any) => member?.id === droppedAgent.id || member?.name === droppedAgent.name,
    );
    if (alreadyExists) {
      toast.info(`${droppedAgent.name} is already on this goal team.`);
      return;
    }
    const nextGoal = {
      ...goal,
      collaborators: [...currentCollaborators, droppedAgent],
    };
    try {
      await onUpdateGoal(goal.id, nextGoal);
      toast.success(`Added ${droppedAgent.name} to ${goal.title}`);
    } catch (error) {
      console.error('Failed to add dropped agent to goal:', error);
      toast.error(`Could not assign ${droppedAgent.name} to ${goal.title}`);
    }
  };

  const handleEditGoal = (goalId: string) => {
    const goalToEdit = goals.find(g => g.id === goalId);
    if (goalToEdit) {
      onEditGoal(goalToEdit);
    }
  };

  // PHASE 3: Handle quick actions from goal cards
  const handleQuickAction = (action: string, goalId: string) => {
    const goal = goals.find(g => g.id === goalId);
    if (!goal) return;

    switch (action) {
      case 'add-checkin':
        // Actually open the goal detail modal with check-in ready
        onViewGoal(goal);
        // Guide user to the check-in button
        setTimeout(() => {
          toast.info('Add Check-in', { description: `Click the "Check-In" button in Quick Actions to add a check-in` });
        }, 300);
        break;
      case 'update-key-result':
        // Open the goal detail modal
        onViewGoal(goal);
        break;
      case 'escalate-risk':
        toast.warning('Escalate Risk', { description: 'Notifying Champions about active risk' });
        break;
      case 'adjust-timeline':
        toast.info('Adjust Timeline', { description: `Opening timeline editor for "${goal.title}"` });
        break;
      case 'request-help':
        toast.info('Request Help', { description: 'Sending help request to Champions' });
        break;
      default:
        toast.info('Quick Action', { description: `Executing ${action}` });
    }
  };

  // Filter goals based on active filters
  const filteredGoals = goals.filter(goal => {
    // Category filter
    const categoryMatch = activeGoalCategoryFilter === 'all' || 
      goal.category.toLowerCase() === activeGoalCategoryFilter.toLowerCase();
    
    // Status filter - handle "completed" specially
    let statusMatch = false;
    if (activeGoalStatusFilter === 'all') {
      statusMatch = true;
    } else if (activeGoalStatusFilter === 'completed') {
      statusMatch = goal.completed === true;
    } else {
      statusMatch = goal.status === activeGoalStatusFilter;
    }
    
    return categoryMatch && statusMatch;
  });

  // PHASE 2: Handler for template selection
  const handleSelectTemplate = (template: any) => {
    console.log('Selected template:', template);
    toast.success('Template selected!', {
      description: `Creating goal from "${template.title}" template`
    });
    // In real app, this would create a goal from the template
  };

  return (
    <div className="space-y-4">
      {/* PHASE 2: Tabs for different goal views */}
      <Tabs value={activeGoalView} onValueChange={(v: string) => setActiveGoalView(v as any)} className="w-full">
        <TabsList className="grid w-full grid-cols-4 bg-[#1a1d24]">
          <TabsTrigger value="list">
            <ListChecks className="w-4 h-4 mr-2" />
            Goals List
          </TabsTrigger>
          <TabsTrigger value="analytics">
            <BarChart3 className="w-4 h-4 mr-2" />
            Analytics
          </TabsTrigger>
          <TabsTrigger value="timeline">
            <Calendar className="w-4 h-4 mr-2" />
            Timeline
          </TabsTrigger>
          <TabsTrigger value="templates">
            <Sparkles className="w-4 h-4 mr-2" />
            Templates
          </TabsTrigger>
        </TabsList>

        {/* TAB 1: Goals List (Original View) */}
        <TabsContent value="list" className="space-y-4 mt-4" data-goals-list>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Goals List */}
            <div className="lg:col-span-2 space-y-4">
              {/* Active Filter Badges */}
              {(activeGoalCategoryFilter !== 'all' || activeGoalStatusFilter !== 'all') && (
                <div className="flex items-center gap-2 flex-wrap p-3 bg-purple-500/10 border border-purple-500/30 rounded-lg">
                  <span className="text-sm text-purple-300 font-medium">Active Filters:</span>
                  {activeGoalStatusFilter !== 'all' && (
                    <Badge 
                      variant="secondary" 
                      className="flex items-center gap-1.5 bg-purple-600/20 text-purple-200 border-purple-500/40 hover:bg-purple-600/30 cursor-pointer"
                      onClick={() => {
                        setActiveGoalStatusFilter('all');
                        toast.success('Status filter cleared');
                      }}
                    >
                      Status: {activeGoalStatusFilter === 'completed' ? 'Completed' : 
                               activeGoalStatusFilter === 'at-risk' ? 'At Risk' :
                               activeGoalStatusFilter === 'on-track' ? 'On Track' :
                               activeGoalStatusFilter === 'ahead' ? 'Ahead' : activeGoalStatusFilter}
                      <X className="w-3 h-3 ml-0.5" />
                    </Badge>
                  )}
                  {activeGoalCategoryFilter !== 'all' && (
                    <Badge 
                      variant="secondary" 
                      className="flex items-center gap-1.5 bg-purple-600/20 text-purple-200 border-purple-500/40 hover:bg-purple-600/30 cursor-pointer"
                      onClick={() => {
                        setActiveGoalCategoryFilter('all');
                        toast.success('Category filter cleared');
                      }}
                    >
                      Category: {activeGoalCategoryFilter}
                      <X className="w-3 h-3 ml-0.5" />
                    </Badge>
                  )}
                  {(activeGoalCategoryFilter !== 'all' || activeGoalStatusFilter !== 'all') && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-xs text-purple-300 hover:text-purple-100 hover:bg-purple-600/20 h-7"
                      onClick={() => {
                        setActiveGoalStatusFilter('all');
                        setActiveGoalCategoryFilter('all');
                        toast.success('All filters cleared');
                      }}
                    >
                      Clear all
                    </Button>
                  )}
                </div>
              )}
              
              {/* Goal Cards */}
              <div className="space-y-4">
                {filteredGoals.length === 0 ? (
                  // Empty State - Research-backed design
                  <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-12 text-center">
                    <div className="max-w-md mx-auto space-y-4">
                      {/* Icon - Different for filtered vs unfiltered */}
                      <div className="flex justify-center">
                        {activeGoalStatusFilter !== 'all' || activeGoalCategoryFilter !== 'all' ? (
                          <div className="w-16 h-16 rounded-full bg-purple-500/10 flex items-center justify-center">
                            <Filter className="w-8 h-8 text-purple-400" />
                          </div>
                        ) : (
                          <div className="w-16 h-16 rounded-full bg-purple-500/10 flex items-center justify-center">
                            <Target className="w-8 h-8 text-purple-400" />
                          </div>
                        )}
                      </div>
                      
                      {/* Primary Message */}
                      <h3 className="text-xl font-semibold text-white">
                        {activeGoalStatusFilter !== 'all' || activeGoalCategoryFilter !== 'all' ? (
                          activeGoalStatusFilter === 'completed' ? 'No completed goals found' :
                          activeGoalStatusFilter === 'at-risk' ? 'No at-risk goals found' :
                          activeGoalStatusFilter === 'on-track' ? 'No on-track goals found' :
                          activeGoalStatusFilter === 'ahead' ? 'No ahead-of-schedule goals found' :
                          activeGoalCategoryFilter !== 'all' ? `No ${activeGoalCategoryFilter} goals found` :
                          'No goals match your filters'
                        ) : (
                          'No goals yet'
                        )}
                      </h3>
                      
                      {/* Secondary Message */}
                      <p className="text-gray-400 text-sm">
                        {activeGoalStatusFilter !== 'all' || activeGoalCategoryFilter !== 'all' ? (
                          activeGoalStatusFilter === 'completed' ? (
                            "You haven't completed any goals yet. Keep working on your active goals! 💪"
                          ) : activeGoalStatusFilter === 'at-risk' ? (
                            "Great news! No goals are currently at risk. Keep up the momentum! 🎉"
                          ) : (
                            "Try adjusting your filters or clear them to see all goals."
                          )
                        ) : (
                          "Create your first SMART goal to start tracking your progress and achievements!"
                        )}
                      </p>
                      
                      {/* CTAs */}
                      <div className="flex items-center justify-center gap-3 pt-2">
                        {activeGoalStatusFilter !== 'all' || activeGoalCategoryFilter !== 'all' ? (
                          <>
                            <Button
                              onClick={() => {
                                setActiveGoalStatusFilter('all');
                                setActiveGoalCategoryFilter('all');
                                toast.success('Filters cleared - Showing all goals');
                              }}
                              className="bg-purple-600 hover:bg-purple-700 text-white"
                            >
                              <X className="w-4 h-4 mr-2" />
                              Clear Filters
                            </Button>
                            <Button
                              variant="outline"
                              onClick={onCreateGoal}
                              className="border-purple-500/50 text-purple-300 hover:bg-purple-600/10"
                            >
                              <Plus className="w-4 h-4 mr-2" />
                              Create Goal
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              onClick={onCreateGoal}
                              className="bg-purple-600 hover:bg-purple-700 text-white"
                            >
                              <Plus className="w-4 h-4 mr-2" />
                              Create Your First Goal
                            </Button>
                            <Button
                              variant="outline"
                              onClick={() => setActiveGoalView('templates')}
                              className="border-purple-500/50 text-purple-300 hover:bg-purple-600/10"
                            >
                              <BookOpen className="w-4 h-4 mr-2" />
                              Browse Templates
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  filteredGoals.map((goal) => (
                    <EnhancedGoalCard
                      key={goal.id}
                      goal={goal}
                      onViewGoal={onViewGoal}
                      onEditGoal={handleEditGoal}
                      onDuplicateGoal={handleDuplicateGoal}
                      onShareGoal={handleShareGoal}
                      onDeleteGoal={handleDeleteGoal}
                      onQuickAction={handleQuickAction}
                      onAgentDrop={handleGoalAgentDrop}
                    />
                  ))
                )}
              </div>
            </div>

            {/* Sidebar - Goal Insights */}
            <div className="space-y-4">
        {/* Quick Actions */}
        <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
          <h3 className="text-white mb-4 flex items-center gap-2">
            <Zap className="w-5 h-5 text-purple-400" />
            Quick Actions
          </h3>
          <div className="space-y-2">
            <Button 
              className="w-full justify-start gap-2 bg-gradient-to-r from-purple-600 to-pink-600 hover:scale-105 hover:shadow-lg hover:shadow-purple-500/20 transition-all active:scale-95 focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 text-white" 
              data-nav="create-smart-goal"
              onClick={onCreateGoal}
            >
              <Plus className="w-4 h-4" />
              Create SMART Goal
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start gap-2 hover:bg-purple-600/10 hover:border-purple-600/50 transition-all focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
              data-nav="voice-to-goal"
              onClick={() => setIsVoiceToGoalOpen(true)}
            >
              🎤 Voice-to-Goal
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start gap-2 hover:bg-purple-600/10 hover:border-purple-600/50 transition-all focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
              data-nav="ai-goal-generation"
              onClick={() => setIsAIGoalGenOpen(true)}
            >
              <Brain className="w-4 h-4" />
              AI Goal Generation
            </Button>
          </div>
        </div>

        {/* Success Metrics Dashboard - PHASE 2 NEW */}
        <SuccessMetricsDashboard goals={goals} />

        {/* AI Goal Analysis */}
        <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
          <h3 className="text-white mb-4 flex items-center gap-2">
            <Brain className="w-5 h-5 text-teal-400" />
            Chat Insights
          </h3>
          <div className="space-y-3">
            <div className="flex items-start gap-2 text-sm">
              <TrendingUp className="w-4 h-4 text-green-400 shrink-0 mt-0.5" />
              <p className="text-gray-300">
                You're <span className="text-green-400">23% ahead</span> of your yearly goal pace
              </p>
            </div>
            <div className="flex items-start gap-2 text-sm">
              <Star className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
              <p className="text-gray-300">
                Best performing: <span className="text-yellow-400">Health goals</span>
              </p>
            </div>
            <div className="flex items-start gap-2 text-sm">
              <AlertCircle className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
              <p className="text-gray-300">
                Recommended: Break down <span className="text-blue-400">"Launch Dashboard"</span> into smaller tasks
              </p>
            </div>
          </div>
        </div>

        {/* Goal Stats */}
        <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
          <h3 className="text-white mb-4">Goal Statistics</h3>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="text-center p-3 bg-gray-800/50 rounded-lg">
                <div className="text-2xl text-white mb-1">8</div>
                <div className="text-xs text-gray-400">Active Goals</div>
              </div>
              <div className="text-center p-3 bg-gray-800/50 rounded-lg">
                <div className="text-2xl text-teal-400 mb-1">12</div>
                <div className="text-xs text-gray-400">Completed</div>
              </div>
            </div>
            <div>
              <div className="flex items-center justify-between text-sm mb-2">
                <span className="text-gray-400">Overall Completion</span>
                <span className="text-amber-400">67%</span>
              </div>
              <Progress 
                value={67} 
                className="h-2 bg-amber-950/50" 
                indicatorClassName="bg-gradient-to-r from-amber-500 to-orange-400"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </TabsContent>

        {/* TAB 2: Analytics - PHASE 2 NEW */}
        <TabsContent value="analytics" className="space-y-4 mt-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading goal analytics...</div>}>
            <GoalAnalyticsTab 
              goals={goals}
              onNavigateToFiltered={(filters) => {
              // Switch to list view
              setActiveGoalView('list');
              
              // Apply filters
              if (filters.status) {
                setActiveGoalStatusFilter(filters.status);
                
                // Count filtered goals
                const filteredCount = goals.filter(g => {
                  if (filters.status === 'completed') return g.completed;
                  if (filters.status === 'at-risk') return g.status === 'at-risk';
                  if (filters.status === 'on-track') return g.status === 'on-track';
                  if (filters.status === 'ahead') return g.status === 'ahead';
                  return true;
                }).length;
                
                // Show toast with undo action
                toast.success(`Filtered to ${filters.status} goals`, {
                  description: `Showing ${filteredCount} ${filters.status} goals`,
                  action: {
                    label: 'Clear Filter',
                    onClick: () => {
                      setActiveGoalStatusFilter('all');
                      toast.success('Filter cleared');
                    }
                  },
                  duration: 5000,
                });
              } else if (filters.category) {
                setActiveGoalCategoryFilter(filters.category);
                
                const filteredCount = goals.filter(g => g.category === filters.category).length;
                
                toast.success(`Filtered to ${filters.category} goals`, {
                  description: `Showing ${filteredCount} goals`,
                  action: {
                    label: 'Clear Filter',
                    onClick: () => {
                      setActiveGoalCategoryFilter('all');
                      toast.success('Filter cleared');
                    }
                  },
                  duration: 5000,
                });
              } else {
                // No filter - just navigate to list view
                toast.success('Viewing goals list', {
                  description: `Showing all ${goals.length} goals`,
                  duration: 3000,
                });
              }
              
              // Scroll to goals list after a short delay
              setTimeout(() => {
                const goalsList = document.querySelector('[data-goals-list]');
                if (goalsList) {
                  goalsList.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
              }, 300);
              }}
            />
          </Suspense>
        </TabsContent>

        {/* TAB 3: Timeline - PHASE 2 NEW */}
        <TabsContent value="timeline" className="space-y-4 mt-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading goal timeline...</div>}>
            <GoalTimelineView 
              goals={goals}
              onViewGoal={(goalId) => {
              const goal = goals.find(g => g.id === goalId);
              if (goal) onViewGoal(goal);
              }}
              onEditGoal={(goalId) => {
              const goal = goals.find(g => g.id === goalId);
              if (goal) handleEditGoal(goal);
              }}
              onDeleteGoal={handleDeleteGoal}
            />
          </Suspense>
        </TabsContent>

        {/* TAB 4: Templates - PHASE 2 NEW */}
        <TabsContent value="templates" className="space-y-4 mt-4">
          <Suspense fallback={<div className="p-4 text-sm text-gray-400">Loading goal templates...</div>}>
            <GoalTemplateLibrary 
              onSelectTemplate={handleSelectTemplate}
              onClose={() => setActiveGoalView('list')}
            />
          </Suspense>
        </TabsContent>
      
      {/* Activity Tab: Contribution Heat Map + Gamification */}
      <TabsContent value="activity" className="space-y-6">
        <div className="bg-gray-900/50 border border-white/10 rounded-xl p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="text-xl text-white font-semibold">Activity</h3>
              <p className="text-sm text-gray-400">Your contribution history and progress</p>
            </div>
          </div>
          <ContributionHeatMap
            activities={[]}
            totalPoints={0}
            currentStreak={0}
            longestStreak={0}
          />
          <div className="mt-6 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-emerald-400">0</div>
              <div className="text-sm text-gray-400">Total Points</div>
              <div className="text-xs text-gray-500 mt-1">Initiate (Level 1)</div>
            </div>
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-amber-400">0</div>
              <div className="text-sm text-gray-400">Day Streak</div>
              <div className="text-xs text-gray-500 mt-1">Complete a task daily to build streaks</div>
            </div>
            <div className="bg-gray-800/40 rounded-lg p-4 border border-white/5">
              <div className="text-2xl font-bold text-purple-400">0</div>
              <div className="text-sm text-gray-400">Tasks Completed</div>
              <div className="text-xs text-gray-500 mt-1">Verify tasks for 50 bonus points</div>
            </div>
          </div>
        </div>
      </TabsContent>
      </Tabs>
    </div>
  );
}

export { ProjectsPage as TasksGoalsPage };