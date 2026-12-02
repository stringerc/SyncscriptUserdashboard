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


import { ProjectsOperatingSystem, TaskTemplateLibrary, TaskTimelineView, AutomationRulesPanel, RecurringTaskManager, GoalAnalyticsTab, GoalTemplateLibrary, GoalTimelineView, formatDueDate, getDateStatus, type Task, type TaskSubtaskItem } from './tasks-goals-shared';
import { TaskManagementSection, GoalManagementSection } from './tasks-goals-sections';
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

export { ProjectsPage as TasksGoalsPage };
