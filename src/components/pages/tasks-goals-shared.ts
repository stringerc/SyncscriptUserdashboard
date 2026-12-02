/**
 * TasksGoalsPage shared bits — lazy-loaded tab components + due-date
 * helpers used by both ProjectsPage and the extracted section components.
 */

import { lazy } from 'react';
import { format } from 'date-fns';

export const ProjectsOperatingSystem = lazy(() =>
  import('../projects/ProjectsOperatingSystem').then((module) => ({
    default: module.ProjectsOperatingSystem,
  })),
);
export const TaskTemplateLibrary = lazy(() =>
  import('../team/TaskTemplateLibrary').then((module) => ({
    default: module.TaskTemplateLibrary,
  })),
);
export const TaskTimelineView = lazy(() =>
  import('../team/TaskTimelineView').then((module) => ({
    default: module.TaskTimelineView,
  })),
);
export const AutomationRulesPanel = lazy(() =>
  import('../team/AutomationRulesPanel').then((module) => ({
    default: module.AutomationRulesPanel,
  })),
);
export const RecurringTaskManager = lazy(() =>
  import('../team/RecurringTaskManager').then((module) => ({
    default: module.RecurringTaskManager,
  })),
);
export const GoalAnalyticsTab = lazy(() =>
  import('../goals/GoalAnalyticsTab').then((module) => ({
    default: module.GoalAnalyticsTab,
  })),
);
export const GoalTemplateLibrary = lazy(() =>
  import('../goals/GoalTemplateLibrary').then((module) => ({
    default: module.GoalTemplateLibrary,
  })),
);
export const GoalTimelineView = lazy(() =>
  import('../goals/GoalTimelineView').then((module) => ({
    default: module.GoalTimelineView,
  })),
);

// Helper function to format date/time in a user-friendly way with enhanced context
export const formatDueDate = (dueDate: string): string => {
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
export const getDateStatus = (dueDate: string): 'overdue' | 'due-soon' | 'upcoming' | 'future' => {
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


export interface TaskSubtaskItem {
  id: string;
  title: string;
  completed: boolean;
  completedBy?: string | null;
  completedAt?: string | null;
  assignedTo?: { name: string, image?: string, fallback?: string } | { name: string, image?: string, fallback?: string }[];
  steps?: { id?: string, title: string, completed?: boolean, assignedTo?: any, resources?: any[] }[];
  resources?: any[];
}

export interface Task {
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
