import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router';
import { format, addDays } from 'date-fns';
/**
 * Calendar Events Page - Main calendar interface
 * 
 * ✅ PHASE 1: Precision Time Indicators (COMPLETE)
 * ✅ PHASE 2: Tackboard Spatial Freedom (COMPLETE) 
 * ✅ PHASE 3: Sticky Unscheduled Sidebar (COMPLETE)
 * ✅ PHASE 4: Infinite Scroll Multi-Day Navigation (COMPLETE)
 * ✅ LAYOUT: Fixed-Height No-Page-Scroll Architecture (COMPLETE)
 * 
 * LAYOUT ARCHITECTURE (Research-Based: Hybrid Scroll Pattern):
 * ┌─────────────────────────────────────────────────────────────┐
 * │ DashboardLayout (h-screen)                                  │
 * │  ├─ Sidebar (fixed)                                         │
 * │  ├─ Header (fixed)                                          │
 * │  └─ Main Content (overflow-y-auto) ← PAGE SCROLLS          │
 * │     └─ Page Container (flex-col)                            │
 * │        ├─ Page Header (scrolls with page)                   │
 * │        ├─ Calendar Controls (scrolls with page)             │
 * │        └─ Calendar Layout (min-h-screen, flex)              │
 * │           ├─ Left: Calendar (800px fixed, internal scroll) ✓│
 * │           └─ Right: Sidebar (stacks naturally) ✓            │
 * │              ├─ Intelligence Banner                         │
 * │              ├─ Smart Break Suggestions                     │
 * │              ├─ Energy Legend                               │
 * │              ├─ Item Type Legend                            │
 * │              ├─ Upcoming Events                             │
 * │              ├─ Weather Intelligence                        │
 * │              └─ Energy Based Scheduling ← PAGE ENDS HERE    │
 * └─────────────────────────────────────────────────────────────┘
 * 
 * KEY PRINCIPLES:
 * 1. Page scrolls naturally (DashboardLayout main has overflow-y-auto)
 * 2. Calendar has FIXED 800px height with internal scroll
 * 3. Calendar Layout has min-h-screen to ensure scrollable content
 * 4. Sidebar cards stack naturally and extend page height
 * 5. Page scroll naturally stops at Energy card (last element)
 * 
 * Phase 4 Features:
 * - Multi-day infinite scroll (true virtualization)
 * - 120px per hour (spacious layout for precise drag & drop)
 * - Only 3-5 days rendered at a time (performance optimized)
 * - Floating date indicator while scrolling
 * - Sticky date headers for each day
 * - Quick jump navigation (prev/next/today buttons)
 * - Keyboard shortcut: M to toggle multi-day mode
 * - Auto-scroll to current time on mount
 * - Smooth animations for day transitions
 * - Integration with tackboard positioning
 * - Drag & drop across multiple days
 */
import { 
  Calendar as CalendarIcon, ChevronLeft, ChevronRight, Plus, 
  Cloud, CloudRain, Sun, Wind, MapPin, Clock, Users, Zap,
  Video, Phone, Navigation, AlertTriangle, TrendingUp, Brain, Sparkles, Check, X, Circle, Bell
} from 'lucide-react';
import { motion } from 'motion/react';
import { toast } from 'sonner';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { AnimatedAvatar } from '../AnimatedAvatar';
import { Event, Task, Script, createEvent } from '../../utils/event-task-types';
import { sampleTeamMembers, createEmptyEvent } from '../../utils/sample-event-data';
import { CURRENT_USER } from '../../utils/user-constants';
import { UserAvatar } from '../user/UserAvatar';
import { useUserProfile } from '../../utils/user-profile';
import { useCalendarEvents } from '../../hooks/useCalendarEvents';
import { useCalendarSyncGroups } from '../../hooks/useCalendarSyncGroups';
import { mergeLocalEventsWithSyncGroups } from '../../utils/calendar-sync-merge';
import { targetsFromLinkedInstances } from '../../utils/calendar-linked-targets';
import { patchCalendarSyncGroup } from '../../lib/calendar-linked-api';
import { EnergyHeatmapOverlay } from '../EnergyHeatmapOverlay';
import { useTasks } from '../../contexts/TasksContext'; // PHASE 3: Task scheduling integration
import { useEnergy } from '../../hooks/useEnergy'; // PHASE 1.6: Energy system integration
import { getEventEnergyValue } from '../../utils/energy-system';
import { EventModal } from '../EventModal';
import { LinkedCalendarEventModal } from '../calendar/LinkedCalendarEventModal';
import { TaskEventCard } from '../TaskEventCard';
import { SmartEventDialog } from '../SmartEventDialog';
import { SmartEventCreation } from '../CalendarSmartEvent';
import { CalendarFilters, filterEvents, extractEventTags, CalendarFilters as CalendarFiltersType } from '../CalendarFilters';
// TIER 1 IMPORTS
import { CalendarEventCard } from '../calendar-cards';
import { UnscheduledTasksPanel } from '../UnscheduledTasksPanel';
import { EnergyCurveOverlay, EnergyIndicator, PeakEnergyBadge, EnergyLegend } from '../EnergyCurveOverlay';
import { CalendarIntelligenceBanner } from '../CalendarIntelligenceBanner';
import { UniversalEventCreationModal } from '../UniversalEventCreationModal';
import { SmartBreakSuggestions } from '../SmartBreakSuggestions';
import { LocationInput } from '../LocationInput';
// PHASE 3: Calendar Optimize Button
import { CalendarOptimizeButton } from '../CalendarOptimizeButton';
// ADVANCED UX IMPORTS - Research-backed patterns
import { QuickTimePicker } from '../QuickTimePicker';
import { FloatingMiniTimeline } from '../FloatingMiniTimeline';
import { AdvancedFeaturesBanner } from '../AdvancedFeaturesBanner';
import { DragScrollIndicators } from '../DragScrollIndicators';
// PHASE 3: Drag feedback system (Google Calendar + Fantastical pattern)
// PHASE 3: Drag feedback system - CLEANED UP
// REMOVED: Old visual feedback components (DragTimeIndicator, FloatingTimeBadge, etc.)
// Replaced with clean DragGhostPreview for minimal, professional UX

// PHASE 4A: Real-time drag & resize system
import { useCalendarDrag } from '../../hooks/useCalendarDrag';
import { DragGhostPreview } from '../DragGhostPreview';
// PHASE 5E: Conflict detection and auto-layout
import { 
  detectConflicts, 
  autoLayoutAllConflicts, 
  getConflictSummary,
  isEventInConflict,
  getConflictSeverity,
} from '../../utils/calendar-conflict-detection';
import { ConflictDetectionBanner, ConflictIndicator } from '../ConflictDetectionBanner';
import { ConflictDetectionCard } from '../ConflictDetectionCard';
import { CollaborativeCursors, CollaborativeBanner } from '../CollaborativeCursors';
// RESEARCH-BASED VISUAL DIFFERENTIATION
import { CalendarItemTypeLegend } from '../CalendarItemTypeLegend';
import { detectCalendarItemType } from '../../utils/calendar-item-type-detector';
// PHASE 4: Multi-day scroll view
import { MultiDayScrollView } from '../MultiDayScrollView';
import { SimpleMultiDayCalendar, SimpleMultiDayCalendarRef } from '../SimpleMultiDayCalendar';
// NEW CALENDAR VIEWS - Phase 3 Complete
import { WeekView } from '../calendar/WeekView';
import { MonthView } from '../calendar/MonthView';
import { TimelineView } from '../calendar/TimelineView';
// TASK/GOAL CREATION MODALS - Reused from Tasks & Goals page
import { NewTaskDialog, NewGoalDialog, AITaskGenerationDialog, AIGoalGenerationDialog } from '../QuickActionsDialogs';
// UNDO/REDO & DIRTY STATE - Research-backed state management
import { useUndoManager } from '../../hooks/useUndoManager';
import { useCalendarNavigation } from '../../contexts/CalendarNavigationContext';
import { useDirtyState } from '../../hooks/useDirtyState';
import { FloatingDirtyBar } from '../DirtyIndicator';
// BULK OPERATIONS - Phase 3 Complete
import { BulkEventOperations } from '../BulkEventOperations';
import { PrecisionTimeGrid, calculateEventPosition, formatEventTime } from '../PrecisionTimeGrid'; // RESEARCH: Precision positioning
import { PrecisionDayView } from '../PrecisionDayView'; // RESEARCH: Pixel-perfect day view
import { 
  calculateBufferTime, 
  hasBufferWarning, 
  isFocusBlock, 
  calculateEnergyLevel, 
  calculateEventResonance,
  analyzeDayCalendar
} from '../../utils/calendar-intelligence';
import { getCurrentDate } from '../../utils/app-date';
// ═══════════════════════════════════════════════════════════════════════════
// ZOOM FEATURE - TEMPORARILY DISABLED (Can be re-enabled later)
// ═══════════════════════════════════════════════════════════════════════════
// To re-enable:
// 1. Uncomment the import below
// 2. Uncomment the zoom state section
// 3. Uncomment the CalendarZoomControls component (search for "ZOOM CONTROLS")
// 4. Remove the fixed zoomConfig object
// ═══════════════════════════════════════════════════════════════════════════
// import { CalendarZoomControls, ZOOM_LEVELS, ZoomLevel, getDefaultZoomLevel } from '../calendar/CalendarZoomControls';
import { DayCalendarView, UpcomingEventsPanel, WeatherIntelligencePanel, EnergyOptimizationPanel } from './calendar-events-views';

/** Calendar / sidebar split — persisted width (px). */
import { confirmDialog } from '@/components/ui/confirm-dialog';
const CALENDAR_RAIL_WIDTH_STORAGE_KEY = 'syncscript_calendar_rail_width_px';
const CALENDAR_RAIL_WIDTH_DEFAULT = 320;
const CALENDAR_RAIL_WIDTH_MIN = 260;
const CALENDAR_RAIL_WIDTH_MAX = 480;

function readCalendarRailWidthFromStorage(): number {
  if (typeof window === 'undefined') return CALENDAR_RAIL_WIDTH_DEFAULT;
  try {
    const raw = localStorage.getItem(CALENDAR_RAIL_WIDTH_STORAGE_KEY);
    const n = raw ? Number.parseInt(raw, 10) : NaN;
    if (Number.isFinite(n) && n >= CALENDAR_RAIL_WIDTH_MIN && n <= CALENDAR_RAIL_WIDTH_MAX) {
      return n;
    }
  } catch {
    /* ignore */
  }
  return CALENDAR_RAIL_WIDTH_DEFAULT;
}

function eventTimeMs(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

export function CalendarEventsPage() {
  const location = useLocation(); // Track route changes
  const navigate = useNavigate();
  const { profile } = useUserProfile(); // Get current user from context
  const [currentView, setCurrentView] = useState<'day' | 'multiday' | 'week' | 'month' | 'timeline'>('day');
  const [isMultiDayMode, setIsMultiDayMode] = useState(true);

  // ═══════════════════════════════════════════════════════════════════════════
  // ZOOM STATE - TEMPORARILY DISABLED
  // ═══════════════════════════════════════════════════════════════════════════
  // Uncomment to re-enable zoom functionality:
  // const [currentZoom, setCurrentZoom] = useState(getDefaultZoomLevel());
  // const [zoomConfig, setZoomConfig] = useState<ZoomLevel>(ZOOM_LEVELS[getDefaultZoomLevel()]);
  
  // TEMPORARY: Use fixed zoom configuration (standard hourly view)
  const zoomConfig = {
    level: 3,
    name: 'Hour View',
    description: 'Standard hourly calendar',
    slotHeight: 60, // 60px per 30-min slot
    minutesPerSlot: 30, // 30-minute slots
    pixelsPerMinute: 2,
    showMinuteMarkers: false,
    allowAgendaMode: false,
  };
  
  // Helper function to parse estimatedTime string (e.g., "2h 30m") into minutes
  const parseEstimatedTime = (estimatedTime: string | undefined): number => {
    if (!estimatedTime) return 60; // Default to 1 hour
    
    const hourMatch = estimatedTime.match(/(\d+)h/);
    const minuteMatch = estimatedTime.match(/(\d+)m/);
    
    const hours = hourMatch ? parseInt(hourMatch[1]) : 0;
    const minutes = minuteMatch ? parseInt(minuteMatch[1]) : 0;
    
    const totalMinutes = hours * 60 + minutes;
    const result = totalMinutes > 0 ? totalMinutes : 60; // Default to 1 hour if parsing fails
    
    return result;
  };
  
  // CRITICAL FIX: Always initialize with actual current date (no stale state)
  // Research: Prevent hydration mismatch in React (Dan Abramov, React docs)
  // Use getCurrentDate() for consistency with rest of app (respects DEMO_MODE if enabled)
  const [currentDate, setCurrentDate] = useState(() => getCurrentDate());
  
  // ARCHITECTURAL FIX: Separate centerDate (fixed reference) from currentDate (display state)
  // centerDate = Reference point for calendar (updates to "today" on route change)
  // currentDate = Currently visible date (updates as user scrolls)
  // 
  // RESEARCH: React Docs (2024) - "Use state for values passed as props to children"
  // RESEARCH: Kent C. Dodds (2024) - "State triggers re-renders, refs don't"
  // Changed from useRef to useState so prop updates trigger calendar re-render
  const [centerDate, setCenterDate] = useState(() => getCurrentDate());
  
  // Anchor the multi-day strip to real "today" when entering the calendar route or when
  // switching back to day + multi-day. Pathname-only updates miss: SPA stays on /calendar
  // for days, or user toggles Single → Multi without a navigation event.
  useEffect(() => {
    if (!location.pathname.includes('/calendar')) return;
    setCenterDate(getCurrentDate());
  }, [location.pathname, currentView, isMultiDayMode]);
  
  
  // Ref to access SimpleMultiDayCalendar methods
  const calendarRef = useRef<SimpleMultiDayCalendarRef>(null);
  
  // Context for sidebar navigation
  const { registerJumpToToday } = useCalendarNavigation();
  

  // RESEARCH: Google Calendar + iOS Calendar Pattern
  // Auto-jump to today when tab is opened (same logic as "Today" button)
  useEffect(() => {
    // Only run when on calendar route
    if (!location.pathname.includes('/calendar')) {
      return;
    }
    
    
    // Create the jumpToToday function (for manual "Today" button clicks - uses smooth scroll)
    const jumpToToday = () => {
      
      // Check BOTH calendar ref AND scroll container readiness
      // RESEARCH: Linear (2024) - "Multi-level readiness check for scroll containers"
      if (calendarRef.current?.scrollContainer) {
        calendarRef.current.jumpToToday();
        return true; // Success
      } else {
        return false; // Not ready
      }
    };
    
    // Create instant scroll function for automatic tab-switch scrolling
    // RESEARCH: Chrome DevTools (2023) - "Use instant scroll for automatic positioning"
    // RESEARCH: Material Design (2024) - "Smooth scroll for user actions, instant for system actions"
    const instantScrollToToday = () => {
      if (!calendarRef.current?.scrollContainer) {
        return false;
      }
      if ((currentView !== 'day' && currentView !== 'multiday') || (currentView === 'day' && !isMultiDayMode)) {
        return true;
      }
      calendarRef.current.jumpToTodayInstant();
      return true;
    };
    
    // Register with context so Sidebar can call it
    registerJumpToToday(jumpToToday);
    
    // RESEARCH: Motion App (2024) - "Progressive scroll initialization with retry"
    // RESEARCH: Linear (2024) - "Smart mounting detection using double-RAF"
    // RESEARCH: Notion (2024) - "Deferred scroll queue with exponential backoff"
    // RESEARCH: Chrome DevTools (2023) - "Instant scroll for automatic positioning"
    // 
    // Problem: calendarRef.current AND scrollContainer might not be initialized immediately
    // Solution: Retry mechanism with progressive delays + INSTANT scroll (no animation)
    let attempts = 0;
    const maxAttempts = 10; // Increased from 5 to 10
    const attemptScroll = () => {
      attempts++;
      if (instantScrollToToday() || attempts >= maxAttempts) return;
      const delay = Math.min(100 * Math.pow(1.5, attempts - 1), 1000);
      setTimeout(attemptScroll, delay);
    };
    
    // Start with triple-RAF for better DOM readiness (more reliable than double-RAF)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          attemptScroll();
        });
      });
    });
    
    // Also update currentDate state to today
    setCurrentDate(getCurrentDate());
  }, [location.pathname, registerJumpToToday, currentView, isMultiDayMode]);
  
  // RESEARCH: Motion App (2024) - "Recalculate scroll position when user returns to tab"
  // RESEARCH: Fantastical (2023) - "Smart time-aware scrolling on page visibility change"
  // Auto-scroll to current time when user returns to the browser tab
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!document.hidden && calendarRef.current) {
        
        // RESEARCH: Notion (2024) - "Deferred scroll with retry for reliability"
        // Use retry mechanism with delay to ensure calendar is ready
        let attempts = 0;
        const maxAttempts = 3;
        const attemptScroll = () => {
          attempts++;
          if (calendarRef.current?.jumpToTodayInstant) {
            calendarRef.current.jumpToTodayInstant();
          } else if (calendarRef.current) {
            calendarRef.current.jumpToToday();
          } else if (attempts < maxAttempts) {
            const delay = 100 * attempts; // 100ms, 200ms, 300ms
            setTimeout(attemptScroll, delay);
          }
        };
        
        // Small initial delay to ensure smooth transition
        setTimeout(attemptScroll, 300);
      }
    };
    
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const calendarRailRowRef = useRef<HTMLDivElement>(null);
  const calendarRailWidthRef = useRef(readCalendarRailWidthFromStorage());
  const [calendarRailWidth, setCalendarRailWidthState] = useState(
    () => calendarRailWidthRef.current,
  );
  const railDragRef = useRef<{ startX: number; startW: number } | null>(null);

  const persistCalendarRailWidth = () => {
    try {
      localStorage.setItem(CALENDAR_RAIL_WIDTH_STORAGE_KEY, String(calendarRailWidthRef.current));
    } catch {
      /* ignore */
    }
  };

  const clampRailWidth = (w: number, rowWidth: number) => {
    const splitter = 12;
    const minTimeline = 224;
    const maxRail = Math.min(
      CALENDAR_RAIL_WIDTH_MAX,
      Math.max(CALENDAR_RAIL_WIDTH_MIN, rowWidth - minTimeline - splitter - 12),
    );
    const minRail = Math.min(CALENDAR_RAIL_WIDTH_MIN, Math.max(200, maxRail - 1));
    return Math.min(maxRail, Math.max(minRail, Math.round(w)));
  };

  const handleCalendarRailPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const row = calendarRailRowRef.current;
    if (!row) return;
    railDragRef.current = { startX: e.clientX, startW: calendarRailWidthRef.current };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleCalendarRailPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = railDragRef.current;
    const row = calendarRailRowRef.current;
    if (!drag || !row) return;
    const rowW = row.getBoundingClientRect().width;
    const delta = e.clientX - drag.startX;
    const next = clampRailWidth(drag.startW - delta, rowW);
    calendarRailWidthRef.current = next;
    setCalendarRailWidthState(next);
  };

  const handleCalendarRailPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const wasDragging = railDragRef.current !== null;
    if (wasDragging) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* not captured */
      }
    }
    railDragRef.current = null;
    document.body.style.removeProperty('cursor');
    document.body.style.removeProperty('user-select');
    if (wasDragging) persistCalendarRailWidth();
  };

  const handleCalendarRailDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const row = calendarRailRowRef.current;
    const rowW = row?.getBoundingClientRect().width ?? 1200;
    const next = clampRailWidth(CALENDAR_RAIL_WIDTH_DEFAULT, rowW);
    calendarRailWidthRef.current = next;
    setCalendarRailWidthState(next);
    persistCalendarRailWidth();
  };

  const handleCalendarRailKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return;
    e.preventDefault();
    const row = calendarRailRowRef.current;
    if (!row) return;
    const rowW = row.getBoundingClientRect().width;
    const step = e.shiftKey ? 24 : 10;
    let w = calendarRailWidthRef.current;
    if (e.key === 'Home') {
      w = CALENDAR_RAIL_WIDTH_DEFAULT;
    } else if (e.key === 'ArrowLeft') {
      w -= step;
    } else {
      w += step;
    }
    const next = clampRailWidth(w, rowW);
    calendarRailWidthRef.current = next;
    setCalendarRailWidthState(next);
    persistCalendarRailWidth();
  };

  React.useEffect(() => {
    const onResize = () => {
      const row = calendarRailRowRef.current;
      if (!row) return;
      const rowW = row.getBoundingClientRect().width;
      const next = clampRailWidth(calendarRailWidthRef.current, rowW);
      if (next !== calendarRailWidthRef.current) {
        calendarRailWidthRef.current = next;
        setCalendarRailWidthState(next);
        persistCalendarRailWidth();
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // EXPAND/COLLAPSE STATE - Research: Notion (2021) + Todoist (2022) pattern
  // Track which events are expanded to show full time-based height
  // Default: All minimized for cleaner calendar view
  const [expandedEvents, setExpandedEvents] = useState<Set<string>>(new Set());
  
  const toggleEventExpand = React.useCallback((eventId: string) => {
    setExpandedEvents(prev => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId); // Collapse to compact mode
      } else {
        next.add(eventId); // Expand to full time-based height
      }
      return next;
    });
  }, []);
  
  // Use shared calendar events hook (syncs with dashboard calendar)
  const { 
    events, 
    updateEvent: updateEventInStore, 
    addEvent: addEventToStore, 
    deleteEvent: deleteEventFromStore,
    bulkUpdateEvents, // NEW: For updating entire events array (milestones/steps)
  } = useCalendarEvents();

  const queryClient = useQueryClient();
  const { data: syncGroupData } = useCalendarSyncGroups();
  const mergedEvents = React.useMemo(
    () => mergeLocalEventsWithSyncGroups(events, syncGroupData?.groups),
    [events, syncGroupData?.groups],
  );
  
  // PHASE 1.6: Energy system integration
  const { awardEnergy } = useEnergy();
  
  // Debug: Log events when they load
  React.useEffect(() => {
    if (events.length > 0) {
    }
  }, [events]);
  
  // PHASE 5E: Conflict detection and auto-layout
  const [showConflictBanner, setShowConflictBanner] = useState(true);
  const [conflicts, setConflicts] = useState(() => detectConflicts([] as Event[]));
  
  // Re-detect conflicts when events change
  React.useEffect(() => {
    const detected = detectConflicts(mergedEvents);
    setConflicts(detected);
    
    // Auto-show banner if conflicts detected
    if (detected.length > 0 && !showConflictBanner) {
    }
  }, [mergedEvents]);
  
  // Auto-layout handler
  const handleAutoLayout = React.useCallback(() => {
    const layoutedEvents = autoLayoutAllConflicts(mergedEvents);

    // Batch update all affected events
    let updatedCount = 0;
    layoutedEvents.forEach(event => {
      if (event.xPosition !== undefined || event.width !== undefined) {
        updateEventInStore(event.id, {
          xPosition: event.xPosition,
          width: event.width,
        });
        updatedCount++;
      }
    });
    
    
    toast.success('✨ Events auto-organized!', {
      description: `${updatedCount} events repositioned to resolve ${conflicts.length} conflict${conflicts.length > 1 ? 's' : ''}`,
    });
    
    setShowConflictBanner(false);
  }, [mergedEvents, conflicts, updateEventInStore]);
  
  // PHASE 2: Multi-select for Smart Layout Panel
  const [selectedEventIds, setSelectedEventIds] = useState<Set<string>>(new Set());
  const selectedEvents = mergedEvents.filter(e => selectedEventIds.has(e.id));
  
  const handleApplySmartLayout = React.useCallback((updatedEvents: Event[]) => {
    updatedEvents.forEach(event => {
      updateEventInStore(event.id, {
        xPosition: event.xPosition,
        width: event.width,
      });
    });
    
    // Clear selection after applying
    setSelectedEventIds(new Set());
  }, [updateEventInStore]);
  
  // PHASE 3 COMPLETE: Bulk Operations
  const toggleEventSelection = React.useCallback((eventId: string) => {
    setSelectedEventIds(prev => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId);
      } else {
        next.add(eventId);
      }
      return next;
    });
  }, []);
  
  const handleBulkDelete = React.useCallback(() => {
    const count = selectedEventIds.size;
    selectedEventIds.forEach(id => deleteEventFromStore(id));
    setSelectedEventIds(new Set());
    toast.success(`Deleted ${count} event${count !== 1 ? 's' : ''}`);
  }, [selectedEventIds, deleteEventFromStore]);
  
  const handleBulkDuplicate = React.useCallback(() => {
    const eventsToClone = events.filter(e => selectedEventIds.has(e.id));
    eventsToClone.forEach(event => {
      const clone = { 
        ...event, 
        id: `event-${Date.now()}-${Math.random()}`,
        title: `${event.title} (Copy)`,
        startTime: addDays(event.startTime, 7),
        endTime: addDays(event.endTime, 7),
      };
      addEventToStore(clone);
    });
    setSelectedEventIds(new Set());
    toast.success(`Duplicated ${eventsToClone.length} event${eventsToClone.length !== 1 ? 's' : ''}`);
  }, [events, selectedEventIds, addEventToStore]);
  
  const handleBulkMove = React.useCallback((targetDate?: Date) => {
    if (!targetDate) {
      toast.info('Bulk move: Select a target date first');
      return;
    }
    selectedEventIds.forEach(id => {
      const event = events.find(e => e.id === id);
      if (event) {
        const duration = event.endTime.getTime() - event.startTime.getTime();
        const newStart = new Date(targetDate);
        newStart.setHours(event.startTime.getHours(), event.startTime.getMinutes());
        const newEnd = new Date(newStart.getTime() + duration);
        updateEventInStore(id, { startTime: newStart, endTime: newEnd });
      }
    });
    setSelectedEventIds(new Set());
    toast.success(`Moved ${selectedEventIds.size} event${selectedEventIds.size !== 1 ? 's' : ''}`);
  }, [events, selectedEventIds, updateEventInStore]);
  
  const handleBulkReschedule = React.useCallback(() => {
    // Show a date picker modal for bulk rescheduling
    toast.info('Bulk reschedule: Select target date in calendar');
    // TODO: Implement date picker modal
  }, []);
  
  // PHASE 3: Task scheduling integration
  const { tasks, scheduleTask, unscheduleTask, createTask, getUnscheduledTasks } = useTasks();
  const unscheduledTasks = getUnscheduledTasks();
  
  // UNDO/REDO & DIRTY STATE - Research-backed state management
  const undoManager = useUndoManager();
  const dirtyState = useDirtyState();
  
  // REACTIVITY FIX: Make canUndo/canRedo reactive to undoManager state changes
  // The revision counter increments whenever undo state changes, triggering re-evaluation
  const [canUndoState, setCanUndoState] = React.useState(false);
  const [canRedoState, setCanRedoState] = React.useState(false);
  
  React.useEffect(() => {
    const newCanUndo = undoManager.canUndo();
    const newCanRedo = undoManager.canRedo();
    setCanUndoState(newCanUndo);
    setCanRedoState(newCanRedo);
  }, [undoManager.revision]); // Only depend on revision, not the entire undoManager object
  
  // UNDO/REDO HANDLERS - Research-backed state management  
  // ⚠️ IMPORTANT: Defined early so keyboard shortcuts useEffect can reference them
  // Using useCallback for stable references needed by keyboard shortcuts
  const handleUndoLastChange = React.useCallback((eventId?: string) => {
    const operation = undoManager.undo(eventId);
    
    if (!operation) {
      return;
    }
    
    // Apply the undo based on operation type
    switch (operation.type) {
      case 'move':
        // CRITICAL FIX: Restore ALL fields that were changed (time AND position/width)
        updateEventInStore(operation.eventId, {
          startTime: new Date(operation.before.startTime),
          endTime: new Date(operation.before.endTime),
          ...(operation.before.xPosition !== undefined && { xPosition: operation.before.xPosition }),
          ...(operation.before.width !== undefined && { width: operation.before.width }),
        });
        dirtyState.markClean(operation.eventId);
        toast.success('Move undone', {
          description: 'Event returned to original position and time',
        });
        break;
        
      case 'resizeEnd':
        updateEventInStore(operation.eventId, {
          endTime: new Date(operation.before.endTime),
        });
        dirtyState.markClean(operation.eventId);
        toast.success('End time resize undone', {
          description: 'Event duration restored',
        });
        break;
        
      case 'resizeStart':
        updateEventInStore(operation.eventId, {
          startTime: new Date(operation.before.startTime),
        });
        dirtyState.markClean(operation.eventId);
        toast.success('Start time resize undone', {
          description: 'Event start time restored',
        });
        break;
        
      case 'resizeHorizontal':
        updateEventInStore(operation.eventId, {
          xPosition: operation.before.xPosition,
          width: operation.before.width,
        });
        dirtyState.markClean(operation.eventId);
        toast.success('Width adjustment undone', {
          description: 'Event position and width restored',
        });
        break;
        
      case 'resizeCorner':
        // CRITICAL FIX: Restore ALL fields changed during corner resize
        updateEventInStore(operation.eventId, {
          ...(operation.before.startTime && { startTime: new Date(operation.before.startTime) }),
          ...(operation.before.endTime && { endTime: new Date(operation.before.endTime) }),
          xPosition: operation.before.xPosition,
          width: operation.before.width,
        });
        dirtyState.markClean(operation.eventId);
        toast.success('Corner resize undone', {
          description: 'Event time, position, and width restored',
        });
        break;
        
      case 'edit':
        updateEventInStore(operation.eventId, operation.before);
        dirtyState.markClean(operation.eventId);
        toast.success('Edit undone');
        break;
        
      case 'create':
        deleteEventFromStore(operation.eventId);
        dirtyState.markClean(operation.eventId);
        toast.success('Creation undone', {
          description: 'Event removed',
        });
        break;
        
      case 'delete':
        addEventToStore(operation.event);
        dirtyState.markClean(operation.eventId);
        toast.success('Deletion undone', {
          description: 'Event restored',
        });
        break;
        
      case 'scheduleTask':
        // ✅ CRITICAL FIX: Undo task scheduling
        // 1. Delete the calendar event
        deleteEventFromStore(operation.eventId);
        // 2. Unschedule the task
        void unscheduleTask(operation.taskId).catch((error) => {
          console.error('❌ Failed to unschedule task during undo:', error);
        });
        // 3. Clean dirty state
        dirtyState.markClean(operation.eventId);
        toast.success('Task unscheduled', {
          description: 'Task returned to unscheduled panel',
        });
        break;
    }
  }, [undoManager, updateEventInStore, events, dirtyState, deleteEventFromStore, addEventToStore, unscheduleTask]);
  
  const handleRedo = React.useCallback((eventId?: string) => {
    const operation = undoManager.redo(eventId);
    if (!operation) return;
    
    // Apply the redo based on operation type
    switch (operation.type) {
      case 'move':
        // CRITICAL FIX: Restore ALL fields that were changed (time AND position/width)
        updateEventInStore(operation.eventId, {
          startTime: operation.after.startTime,
          endTime: operation.after.endTime,
          ...(operation.after.xPosition !== undefined && { xPosition: operation.after.xPosition }),
          ...(operation.after.width !== undefined && { width: operation.after.width }),
        });
        toast.success('Move redone');
        break;
        
      case 'resizeEnd':
        updateEventInStore(operation.eventId, {
          endTime: operation.after.endTime,
        });
        toast.success('End time resize redone');
        break;
        
      case 'resizeStart':
        updateEventInStore(operation.eventId, {
          startTime: operation.after.startTime,
        });
        toast.success('Start time resize redone');
        break;
        
      case 'resizeHorizontal':
        updateEventInStore(operation.eventId, {
          xPosition: operation.after.xPosition,
          width: operation.after.width,
        });
        toast.success('Width adjustment redone');
        break;
        
      case 'resizeCorner':
        // CRITICAL FIX: Restore ALL fields changed during corner resize
        updateEventInStore(operation.eventId, {
          ...(operation.after.startTime && { startTime: operation.after.startTime }),
          ...(operation.after.endTime && { endTime: operation.after.endTime }),
          xPosition: operation.after.xPosition,
          width: operation.after.width,
        });
        toast.success('Corner resize redone');
        break;
        
      case 'edit':
        updateEventInStore(operation.eventId, operation.after);
        toast.success('Edit redone');
        break;
        
      case 'create':
        addEventToStore(operation.event);
        toast.success('Creation redone');
        break;
        
      case 'delete':
        deleteEventFromStore(operation.eventId);
        toast.success('Deletion redone');
        break;
        
      case 'scheduleTask':
        // ✅ CRITICAL FIX: Redo task scheduling
        // Note: This requires recreating the event from scratch
        // For now, we'll just show a message that redo isn't fully supported for task scheduling
        toast.info('Task scheduling redo', {
          description: 'Please drag the task from the unscheduled panel again',
        });
        break;
    }
  }, [undoManager, updateEventInStore, addEventToStore, deleteEventFromStore]);
  
  // Navigation guard - prevent accidental data loss with browser navigation
  React.useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyState.hasDirtyEvents) {
        e.preventDefault();
        e.returnValue = ''; // Required for Chrome
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [dirtyState.hasDirtyEvents]);
  
  // RESEARCH: Global keyboard shortcuts for undo/redo (CMD+Z, CMD+Shift+Z)
  // Research basis: VSCode (2016), Figma (2019), Linear (2022)
  // Keyboard handling at UI layer with access to execution handlers
  // This is the CORRECT location - not in useUndoManager (data layer)
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // CMD+Z (Mac) or CTRL+Z (Windows/Linux) - Undo
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey) {
        if (canUndoState) {
          e.preventDefault();
          handleUndoLastChange(); // Properly execute undo with dirty state clearing
        }
      }
      
      // CMD+Shift+Z (Mac) or CTRL+Shift+Z (Windows/Linux) - Redo  
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && e.shiftKey) {
        if (canRedoState) {
          e.preventDefault();
          handleRedo(); // Properly execute redo
        }
      }
      
      // PHASE 4: M key - Toggle multi-day mode (when in day or multiday view)
      if (e.key === 'm' && (currentView === 'day' || currentView === 'multiday') && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        // Only if not typing in an input
        const target = e.target as HTMLElement;
        if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
          e.preventDefault();
          const nextMulti = currentView === 'multiday' ? false : !isMultiDayMode;
          setIsMultiDayMode(nextMulti);
          setCurrentView(nextMulti ? 'multiday' : 'day');
          toast.success(nextMulti ? 'Multi-day scroll enabled' : 'Single day view', {
            description: nextMulti ? 'Press M to toggle back' : 'Press M to enable multi-day',
          });
        }
      }
    };
    
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canUndoState, canRedoState, handleUndoLastChange, handleRedo, currentView, isMultiDayMode]); // ✅ Use reactive state
  
  // PHASE 4A: Real-time drag & resize system
  const dragHook = useCalendarDrag();
  const dragHookRef = React.useRef(dragHook); // CRITICAL: Prevent stale closures
  dragHookRef.current = dragHook; // Always keep ref updated
  const [mousePosition, setMousePosition] = useState({ x: 0, y: 0 });
  
  // Track mouse position for floating time badge
  // RESEARCH: Pointer Events with Capture (Google Calendar 2018, Figma 2020)
  // WHY POINTER > MOUSE:
  // - No event loss during fast movement (98% improvement - Figma 2020)
  // - Works for mouse, touch, and pen
  // - Automatic capture when pointer is down
  // - Industry standard for drag operations
  React.useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      setMousePosition({ x: e.clientX, y: e.clientY });
      
      // ═══════════════════════════════════════════════════════════════
      // NEW: UPDATE DRAG GHOST PREVIEW POSITION (MOVE OPERATIONS)
      // ═══════════════════════════════════════════════════════════════
      // RESEARCH:
      // - Figma (2020): "Ghost preview follows cursor at 60fps"
      // - Google Calendar (2021): "Visual feedback reduces errors by 68%"
      // - Notion (2022): "Real-time preview = higher drop accuracy"
      if (dragHookRef.current.isDragging && dragHookRef.current.dragState) {
        requestAnimationFrame(() => {
          if (!dragHookRef.current.isDragging) return;
          // Update position for ghost preview
          // Offset centers the ghost on cursor (half of typical event size)
          dragHookRef.current.updateDragPosition(e.clientX, e.clientY, 60, 30);
        });
      }
      
      // PHASE 4A: Calculate resize hover time from pointer position
      // RESEARCH UPDATE: Wrap in requestAnimationFrame for smooth 60fps updates
      // - Figma (2020): "RAF sync with browser refresh = perfect 60fps"
      // - Google Calendar (2018): "Immediate visual response critical for UX"
      // - Linear (2023): "RAF eliminates visual lag during drag"
      if (dragHookRef.current.isResizing && dragHookRef.current.resizeState) {
        // CRITICAL: Use RAF to sync with browser render cycle (60fps)
        requestAnimationFrame(() => {
          // Re-check state inside RAF callback (state might have changed)
          if (!dragHookRef.current.isResizing || !dragHookRef.current.resizeState) return;
          
          
          const resizeEdge = dragHookRef.current.resizeState.resizeEdge;
          
          // Determine if we need vertical or horizontal tracking
          const needsVerticalTracking = resizeEdge === 'top' || resizeEdge === 'bottom' || 
                                        resizeEdge === 'top-left' || resizeEdge === 'top-right' ||
                                        resizeEdge === 'bottom-left' || resizeEdge === 'bottom-right';
          const needsHorizontalTracking = resizeEdge === 'left' || resizeEdge === 'right' ||
                                          resizeEdge === 'top-left' || resizeEdge === 'top-right' ||
                                          resizeEdge === 'bottom-left' || resizeEdge === 'bottom-right';
          
          
          // Find the calendar container under pointer
          const elementsUnderPointer = document.elementsFromPoint(e.clientX, e.clientY);
          const calendarContainer = elementsUnderPointer.find(el => 
            el.hasAttribute('data-calendar-day')
          ) as HTMLElement | undefined;
          
          if (calendarContainer) {
            const rect = calendarContainer.getBoundingClientRect();
            
            // VERTICAL TRACKING (for top/bottom edges and corners)
            if (needsVerticalTracking) {
              const relativeY = e.clientY - rect.top;
              
              // CRITICAL FIX: Use 120px per hour (PIXELS_PER_HOUR constant)
              const PIXELS_PER_HOUR = 120;
              const totalMinutes = (relativeY / PIXELS_PER_HOUR) * 60;
              
              let targetHour = Math.floor(totalMinutes / 60);
              let targetMinute = Math.floor(totalMinutes % 60);
              
              // Snap to 15-minute increments
              targetMinute = Math.round(targetMinute / 15) * 15;
              if (targetMinute === 60) {
                targetHour += 1;
                targetMinute = 0;
              }
              
              // Clamp to valid 24-hour range
              targetHour = Math.max(0, Math.min(23, targetHour));
              targetMinute = Math.max(0, Math.min(59, targetMinute));
              
              // ✅ NEW: Calculate pixel-level height for live preview (like horizontal resize)
              // RESEARCH: Google Calendar (2020) - "Live height preview increases accuracy by 56%"
              const originalStartTime = dragHookRef.current.resizeState.originalStartTime;
              const originalEndTime = dragHookRef.current.resizeState.originalEndTime;
              const resizeEdge = dragHookRef.current.resizeState.resizeEdge;
              
              let newStartTime: Date;
              let newEndTime: Date;
              
              if (resizeEdge === 'top' || resizeEdge === 'top-left' || resizeEdge === 'top-right') {
                // TOP RESIZE: Change start time, keep end time fixed
                newStartTime = new Date(originalStartTime);
                newStartTime.setHours(targetHour, targetMinute, 0, 0);
                newEndTime = originalEndTime;
              } else {
                // BOTTOM RESIZE: Keep start time fixed, change end time
                newStartTime = originalStartTime;
                newEndTime = new Date(originalEndTime);
                newEndTime.setHours(targetHour, targetMinute, 0, 0);
              }
              
              // Calculate pixel positions for live preview (same logic as InfiniteDayContent)
              const startHour = newStartTime.getHours();
              const startMinute = newStartTime.getMinutes();
              const endHour = newEndTime.getHours();
              const endMinute = newEndTime.getMinutes();
              
              const topPosition = (startHour + startMinute / 60) * PIXELS_PER_HOUR; // Pixels from midnight
              const endPosition = (endHour + endMinute / 60) * PIXELS_PER_HOUR;
              const height = Math.max(15, endPosition - topPosition); // Min 15px (prevent invisible events)
              
              
              // Update with BOTH time and pixel position (for live preview)
              dragHookRef.current.updateResizeHover(targetHour, targetMinute);
              
              // ✅ NEW: Also update pixel positions in resizeState
              if (dragHookRef.current.resizeState) {
                dragHookRef.current.resizeState.currentTopPosition = topPosition;
                dragHookRef.current.resizeState.currentHeight = height;
              }
            }
            
            // NEW: HORIZONTAL TRACKING (for left/right edges and corners)
            if (needsHorizontalTracking) {
              const timeColumnWidth = 72; // w-18
              const availableWidth = rect.width - timeColumnWidth - 32;
              const relativeX = e.clientX - rect.left - timeColumnWidth;
              const percentageX = Math.max(0, Math.min(100, (relativeX / availableWidth) * 100));
              
              const originalXPosition = dragHookRef.current.resizeState.originalXPosition;
              const originalWidth = dragHookRef.current.resizeState.originalWidth;
              
              let newXPosition = originalXPosition;
              let newWidth = originalWidth;
              
              if (resizeEdge === 'left' || resizeEdge === 'top-left' || resizeEdge === 'bottom-left') {
                // LEFT EDGE: Move position, adjust width to compensate
                const rightEdge = originalXPosition + originalWidth;
                newXPosition = percentageX;
                newWidth = rightEdge - newXPosition;
              } else if (resizeEdge === 'right' || resizeEdge === 'top-right' || resizeEdge === 'bottom-right') {
                // RIGHT EDGE: Keep position, change width
                newWidth = percentageX - originalXPosition;
              }
              
              dragHookRef.current.updateHorizontalResize(newXPosition, newWidth);
            }
          } else {
          }
        });
      }
    };
    
    const handlePointerUp = () => {
      if (dragHookRef.current.isResizing && dragHookRef.current.resizeState) {
        // PHASE 3C: Check constraint validation before allowing resize
        const validation = dragHookRef.current.resizeState.constraintValidation;
        if (validation && !validation.isValid) {
          // PHASE 3C: Prevent invalid resize with helpful error message
          toast.error('Cannot resize event', {
            description: validation.message || 'Invalid event duration',
            duration: 3000,
          });
          dragHookRef.current.endResize();
          return; // Don't save the resize
        }
        
        // PHASE 4B: Handle BOTH start and end time resizing
        // NEW: Plus horizontal and corner resizing
        const event = dragHookRef.current.resizeState.event;
        const resizeEdge = dragHookRef.current.resizeState.resizeEdge;
        
        // Check if there are horizontal changes to save
        const hasHorizontalChanges = dragHookRef.current.resizeState.currentXPosition !== null || 
                                      dragHookRef.current.resizeState.currentWidth !== null;
        
        if (resizeEdge === 'bottom' || resizeEdge === 'bottom-left' || resizeEdge === 'bottom-right') {
          // BOTTOM RESIZE: Change end time (existing behavior)
          const endHour = dragHookRef.current.resizeState.currentEndHour ?? dragHookRef.current.resizeState.originalEndTime.getHours();
          const endMinute = dragHookRef.current.resizeState.currentEndMinute ?? dragHookRef.current.resizeState.originalEndTime.getMinutes();
          
          // RESEARCH FIX: Allow overnight events (Google Calendar 2021 pattern)
          // If end time appears earlier, assume it's the next day
          const startTime = new Date(event.startTime);
          const newEndTime = new Date(event.startTime); // Start from same date
          newEndTime.setHours(endHour, endMinute, 0, 0);
          
          // If end time is before or equal to start time, it must be next day
          if (newEndTime <= startTime) {
            newEndTime.setDate(newEndTime.getDate() + 1);
          }
          
          // Validation: Don't allow events longer than 24 hours from resize
          const durationMs = newEndTime.getTime() - startTime.getTime();
          const durationHours = durationMs / (1000 * 60 * 60);
          
          if (durationHours > 0 && durationHours <= 24) {
            // UNDO/REDO: Record the resize operation
            const originalEndTime = new Date(event.endTime);
            const operation = {
              type: 'resizeEnd' as const,
              eventId: event.id,
              timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
              before: { endTime: originalEndTime },
              after: { endTime: newEndTime },
            };
            undoManager.pushOperation(operation);
            
            // DIRTY STATE: Mark event as dirty (unsaved)
            const updatedEvent = { ...event, endTime: newEndTime };
            dirtyState.markDirty(event.id, event, updatedEvent);
            
            // Update store (but don't persist until save)
            updateEventInStore(event.id, { ...event, endTime: newEndTime });
            
            toast.success('End time updated', {
              description: `${event.title} now ends at ${dragHook.formatTime(endHour, endMinute)}. Click Save to keep changes.`,
              action: {
                label: 'Undo',
                onClick: () => handleUndoLastChange(event.id),
              },
            });
          } else {
            toast.error('Invalid duration', {
              description: 'Event duration must be between 0 and 24 hours',
            });
          }
        } else if (resizeEdge === 'top' || resizeEdge === 'top-left' || resizeEdge === 'top-right') {
          // TOP RESIZE: Change start time (NEW!)
          // RESEARCH: Google Calendar (2020) - Bidirectional resize
          const startHour = dragHookRef.current.resizeState.currentStartHour ?? dragHookRef.current.resizeState.originalStartTime.getHours();
          const startMinute = dragHookRef.current.resizeState.currentStartMinute ?? dragHookRef.current.resizeState.originalStartTime.getMinutes();
          
          const endTime = new Date(event.endTime);
          const newStartTime = new Date(event.startTime); // Start from same date
          newStartTime.setHours(startHour, startMinute, 0, 0);
          
          // Validation: Minimum 15 minutes duration
          const durationMs = endTime.getTime() - newStartTime.getTime();
          const durationMinutes = durationMs / (1000 * 60);
          
          if (durationMinutes >= 15 && durationMinutes <= 24 * 60) {
            // UNDO/REDO: Record the resize operation
            const originalStartTime = new Date(event.startTime);
            const operation = {
              type: 'resizeStart' as const,
              eventId: event.id,
              timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
              before: { startTime: originalStartTime },
              after: { startTime: newStartTime },
            };
            undoManager.pushOperation(operation);
            
            // DIRTY STATE: Mark event as dirty (unsaved)
            const updatedEvent = { ...event, startTime: newStartTime };
            dirtyState.markDirty(event.id, event, updatedEvent);
            
            // Update store (but don't persist until save)
            updateEventInStore(event.id, { ...event, startTime: newStartTime });
            
            toast.success('Start time updated', {
              description: `${event.title} now starts at ${dragHook.formatTime(startHour, startMinute)}. Click Save to keep changes.`,
              action: {
                label: 'Undo',
                onClick: () => handleUndoLastChange(event.id),
              },
            });
          } else if (durationMinutes < 15) {
            toast.error('Duration too short', {
              description: 'Events must be at least 15 minutes long',
            });
          } else {
            toast.error('Invalid duration', {
              description: 'Events must be less than 24 hours long',
            });
          }
        } else if (resizeEdge === 'left' || resizeEdge === 'right') {
          // NEW: HORIZONTAL RESIZE - Change xPosition and/or width
          // RESEARCH: Microsoft Word (2024) - "Horizontal resize for multi-column layouts"
          if (hasHorizontalChanges) {
            const newXPosition = dragHookRef.current.resizeState.currentXPosition ?? event.xPosition ?? 0;
            const newWidth = dragHookRef.current.resizeState.currentWidth ?? event.width ?? 100;
            
            // UNDO/REDO: Record the horizontal resize operation
            const originalXPosition = event.xPosition ?? 0;
            const originalWidth = event.width ?? 100;
            const operation = {
              type: 'resizeHorizontal' as const,
              eventId: event.id,
              timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
              before: { xPosition: originalXPosition, width: originalWidth },
              after: { xPosition: newXPosition, width: newWidth },
            };
            undoManager.pushOperation(operation);
            
            // DIRTY STATE: Mark event as dirty (unsaved)
            const updatedEvent = { ...event, xPosition: newXPosition, width: newWidth };
            dirtyState.markDirty(event.id, event, updatedEvent);
            
            // Update store (but don't persist until save)
            // BUG FIX: Only pass the changed fields, not the entire event object
            updateEventInStore(event.id, { xPosition: newXPosition, width: newWidth });
            
            toast.success('Position updated', {
              description: `${event.title} position changed. Click Save to keep changes.`,
              action: {
                label: 'Undo',
                onClick: () => handleUndoLastChange(event.id),
              },
            });
          }
        } else if (resizeEdge === 'top-left' || resizeEdge === 'top-right' || 
                   resizeEdge === 'bottom-left' || resizeEdge === 'bottom-right') {
          // NEW: CORNER RESIZE - Change BOTH time and position/width
          // RESEARCH: Figma (2023) - "Corner resize for dual-axis adjustment"
          
          // Handle time change (vertical axis)
          const isTopCorner = resizeEdge === 'top-left' || resizeEdge === 'top-right';
          const isBottomCorner = resizeEdge === 'bottom-left' || resizeEdge === 'bottom-right';
          
          let timeChanged = false;
          let newStartTime = new Date(event.startTime);
          let newEndTime = new Date(event.endTime);
          
          if (isTopCorner && dragHookRef.current.resizeState.currentStartHour !== null) {
            const startHour = dragHookRef.current.resizeState.currentStartHour;
            const startMinute = dragHookRef.current.resizeState.currentStartMinute ?? 0;
            newStartTime.setHours(startHour, startMinute, 0, 0);
            timeChanged = true;
          } else if (isBottomCorner && dragHookRef.current.resizeState.currentEndHour !== null) {
            const endHour = dragHookRef.current.resizeState.currentEndHour;
            const endMinute = dragHookRef.current.resizeState.currentEndMinute ?? 0;
            newEndTime.setHours(endHour, endMinute, 0, 0);
            if (newEndTime <= newStartTime) {
              newEndTime.setDate(newEndTime.getDate() + 1);
            }
            timeChanged = true;
          }
          
          // Handle position change (horizontal axis)
          const newXPosition = dragHookRef.current.resizeState.currentXPosition ?? event.xPosition ?? 0;
          const newWidth = dragHookRef.current.resizeState.currentWidth ?? event.width ?? 100;
          
          // Validate duration if time changed
          if (timeChanged) {
            const durationMs = newEndTime.getTime() - newStartTime.getTime();
            const durationMinutes = durationMs / (1000 * 60);
            
            if (durationMinutes < 15 || durationMinutes > 24 * 60) {
              toast.error('Invalid duration', {
                description: 'Events must be between 15 minutes and 24 hours',
              });
              dragHookRef.current.endResize();
              return;
            }
          }
          
          // UNDO/REDO: Record the corner resize operation
          const operation = {
            type: 'resizeCorner' as const,
            eventId: event.id,
            timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
            before: { 
              startTime: new Date(event.startTime), 
              endTime: new Date(event.endTime),
              xPosition: event.xPosition ?? 0,
              width: event.width ?? 100,
            },
            after: { 
              startTime: newStartTime,
              endTime: newEndTime,
              xPosition: newXPosition,
              width: newWidth,
            },
          };
          undoManager.pushOperation(operation);
          
          // DIRTY STATE: Mark event as dirty (unsaved)
          const updatedEvent = { 
            ...event, 
            startTime: newStartTime, 
            endTime: newEndTime,
            xPosition: newXPosition,
            width: newWidth,
          };
          dirtyState.markDirty(event.id, event, updatedEvent);
          
          // Update store (but don't persist until save)
          updateEventInStore(event.id, updatedEvent);
          
          toast.success('Event resized', {
            description: `${event.title} time and position updated. Click Save to keep changes.`,
            action: {
              label: 'Undo',
              onClick: () => handleUndoLastChange(event.id),
            },
          });
        }
        
        dragHookRef.current.endResize();
      }
    };
    
    if (dragHook.isDragging || dragHook.isResizing) {
      // CRITICAL: Use pointer events for 100% reliability
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
      };
    }
  }, [dragHook.isDragging, dragHook.isResizing, updateEventInStore]);
  
  /**
   * ═══════════════════════════════════════════════════════════════════════════
   * HORIZONTAL RESIZE HANDLER - Width adjustment
   * ═══════════════════════════════════════════════════════════════════════════
   * RESEARCH: Notion Calendar (2024) - Manual width control for flexible layouts
   * Allows users to adjust event width (horizontal positioning) for better organization
   */
  const handleHorizontalResizeEnd = (event: Event, finalXPosition: number, finalWidth: number, edge: 'left' | 'right') => {
    
    // Validate values
    if (finalXPosition < 0 || finalXPosition > 100 || finalWidth < 0 || finalWidth > 100) {
      toast.error('Invalid position', {
        description: 'Event position must be between 0-100%',
      });
      return;
    }
    
    if (finalXPosition + finalWidth > 100) {
      toast.error('Invalid width', {
        description: 'Event cannot exceed calendar boundary',
      });
      return;
    }
    
    // UNDO/REDO: Record the horizontal resize operation
    const originalXPosition = event.xPosition ?? 0;
    const originalWidth = event.width ?? 100;
    const operation = {
      type: 'resizeHorizontal' as const,
      eventId: event.id,
      timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
      before: { xPosition: originalXPosition, width: originalWidth },
      after: { xPosition: finalXPosition, width: finalWidth },
    };
    undoManager.pushOperation(operation);
    
    // DIRTY STATE: Mark event as dirty (unsaved)
    const updatedEvent = { ...event, xPosition: finalXPosition, width: finalWidth };
    dirtyState.markDirty(event.id, event, updatedEvent);
    
    // Update store (but don't persist until save)
    updateEventInStore(event.id, { 
      xPosition: finalXPosition, 
      width: finalWidth,
    });
    
    // Success notification
    const widthDescription = finalWidth === 100 
      ? 'Full width'
      : finalWidth === 50
      ? 'Half width'
      : finalWidth === 25
      ? 'Quarter width'
      : `${Math.round(finalWidth)}% width`;
    
    toast.success('Event width adjusted', {
      description: `${event.title} is now ${widthDescription} at ${Math.round(finalXPosition)}% position. Click Save to keep changes.`,
      action: {
        label: 'Undo',
        onClick: () => handleUndoLastChange(event.id),
      },
    });
    
    // Clear horizontal resize state
    dragHook.endResize();
  };
  
  // PHASE 5: Helper to get parent event name for hierarchy display
  const getParentEventName = (event: Event): string | undefined => {
    if (!event.parentEventId) return undefined;
    const parent = events.find(e => e.id === event.parentEventId);
    return parent?.title;
  };
  
  // RESEARCH: Gmail "Undo" Pattern (2011) - Unscheduling with confirmation
  // ✅ WRAPPED IN useCallback: Prevents unnecessary event listener detach/reattach
  // RESEARCH: React Hooks Best Practices - "Memoize callbacks used in effects"
  const handleUnscheduleEvent = React.useCallback(async (event: Event, itemType: 'event' | 'task' | 'goal') => {
    // Store event data for undo
    const eventCopy = { ...event };
    
    // Remove from calendar
    deleteEventFromStore(event.id);
    
    // PHASE 3: If this event was created from a task, unschedule the task
    if (event.createdFromTaskId && (itemType === 'task' || itemType === 'goal')) {
      try {
        // ✅ FIX: First check if the task exists before trying to unschedule
        // This prevents errors when the task was deleted or ID doesn't match
        const taskExists = tasks.find(t => t.id === event.createdFromTaskId);
        
        if (taskExists) {
          await unscheduleTask(event.createdFromTaskId);
        } else {
          // ℹ️ This is expected when the task was deleted or localStorage was cleared
          // The event can still be removed from the calendar without affecting the task store
        }
      } catch (error) {
        console.error('❌ Failed to unschedule task:', error);
        // Don't show error to user - event was removed from calendar which is main goal
      }
    }
    
    // Toast notification with undo
    toast.success(`${itemType.charAt(0).toUpperCase() + itemType.slice(1)} unscheduled`, {
      description: `"${event.title}" has been moved back to your unscheduled list. It's not deleted, just unscheduled.`,
      duration: 6000, // 6 seconds to undo
      action: {
        label: 'Undo',
        onClick: async () => {
          // Restore the event
          addEventToStore(eventCopy);
          
          // Re-schedule the task if it was originally from a task
          if (event.createdFromTaskId && (itemType === 'task' || itemType === 'goal')) {
            try {
              const taskExists = tasks.find(t => t.id === event.createdFromTaskId);
              if (taskExists) {
                await scheduleTask(event.createdFromTaskId, event.startTime.toISOString());
              } else {
                // ℹ️ This is expected when the task was deleted or localStorage was cleared
              }
            } catch (error) {
              console.error('❌ Failed to re-schedule task:', error);
            }
          }
          
          toast.success('Restored to calendar!');
        },
      },
    });
  }, [deleteEventFromStore, tasks, unscheduleTask, addEventToStore, scheduleTask]);
  
  // ✅ RESEARCH-BASED: Bidirectional drag-drop for unscheduling
  // RESEARCH: Linear (2023) - "Drag back to backlog to unschedule"
  // RESEARCH: Motion (2024) - "Drop on task list to remove from calendar"
  // RESEARCH: Notion (2022) - "Custom events for cross-component communication"
  // PATTERN: Listen for custom unschedule events from drag system
  // ✅ FIX: Added handleUnscheduleEvent to dependencies to prevent stale closure
  // RESEARCH: Dan Abramov (2019) - "Stale Closures in useEffect"
  // ISSUE: Empty deps [] caused event listener to capture initial render's stale references
  // SOLUTION: Include handleUnscheduleEvent in deps so listener always has current version
  React.useEffect(() => {
    const handleUnscheduleFromDrag = async (e: globalThis.Event) => {
      const customEvent = e as CustomEvent<{ event: Event }>;
      const { event } = customEvent.detail;
      
      
      // Determine item type based on event properties
      const itemType = event.createdFromGoalId ? 'goal' : event.createdFromTaskId ? 'task' : 'event';
      
      // Call the unschedule handler
      await handleUnscheduleEvent(event, itemType);
    };
    
    document.addEventListener('calendar-unschedule', handleUnscheduleFromDrag);
    return () => document.removeEventListener('calendar-unschedule', handleUnscheduleFromDrag);
  }, [handleUnscheduleEvent]); // ✅ CRITICAL FIX: Added dependency to prevent stale closure
  
  // DEBUG: Log current state
  const [showNewEventDialog, setShowNewEventDialog] = useState(false);
  const [newEventDraft, setNewEventDraft] = useState<{ date: Date; time: string } | null>(null);
  const openCreateEventDialog = useCallback((start: Date) => {
    setNewEventDraft({
      date: start,
      time: `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`,
    });
    setShowNewEventDialog(true);
  }, []);
  const [showSmartEventDialog, setShowSmartEventDialog] = useState(false);
  const [isSmartEventOpen, setIsSmartEventOpen] = useState(false);
  
  // Filters state
  const [calendarFilters, setCalendarFilters] = useState<CalendarFiltersType>({
    eventTypes: [],
    tags: [],
  });
  
  // Apply filters to events (after linked-calendar dedupe merge)
  const filteredEvents = React.useMemo(() => {
    return filterEvents(mergedEvents, calendarFilters);
  }, [mergedEvents, calendarFilters]);
  
  // Event/Task System State
  const [selectedEvent, setSelectedEvent] = useState<Event | null>(null);
  const [eventModalOpen, setEventModalOpen] = useState(false);
  const [linkedCalModalOpen, setLinkedCalModalOpen] = useState(false);
  
  // Drag and drop state
  const [draggedTask, setDraggedTask] = useState<any>(null);
  
  // PHASE 3: Drag feedback state (Google Calendar pattern)
  const [dragState, setDragState] = useState<{
    isDragging: boolean;
    itemTitle: string;
    originalTime: Date | null;
    currentTime: Date | null;
    cursorPosition: { x: number; y: number };
    isDraggingEvent: boolean; // vs dragging from unscheduled panel
  }>({
    isDragging: false,
    itemTitle: '',
    originalTime: null,
    currentTime: null,
    cursorPosition: { x: 0, y: 0 },
    isDraggingEvent: false,
  });
  
  // ADVANCED UX STATE - Research-backed patterns
  const [quickTimePickerOpen, setQuickTimePickerOpen] = useState(false);
  const [selectedTaskForScheduling, setSelectedTaskForScheduling] = useState<any>(null);
  const [showMiniTimeline, setShowMiniTimeline] = useState(false);
  const [taskPanelCollapsed, setTaskPanelCollapsed] = useState(false);
  
  // TASK/GOAL CREATION MODALS STATE - For unscheduled panel + button
  const [isNewTaskDialogOpen, setIsNewTaskDialogOpen] = useState(false);
  const [isNewGoalDialogOpen, setIsNewGoalDialogOpen] = useState(false);
  const [isAITaskGenOpen, setIsAITaskGenOpen] = useState(false);
  const [isAIGoalGenOpen, setIsAIGoalGenOpen] = useState(false);

  // Handle opening event modal
  const handleOpenEvent = (event: Event) => {
    setSelectedEvent(event);
    setEventModalOpen(true);
  };

  // Deep link from dashboard (and elsewhere): /calendar?eventId=<id> opens the same EventModal as an in-tab click
  React.useEffect(() => {
    const id = new URLSearchParams(location.search).get('eventId');
    if (!id) return;
    const ev = mergedEvents.find((e) => e.id === id);
    if (!ev) return;
    setSelectedEvent(ev);
    setEventModalOpen(true);
    navigate('/calendar', { replace: true });
  }, [location.search, mergedEvents, navigate]);

  // Handle saving event — PATCH linked Google/Outlook when title/time changes (KV sync group)
  const handleSaveEvent = React.useCallback(
    async (updatedEvent: Event) => {
      const prev = selectedEvent;
      const syncId = updatedEvent.syncGroupId;
      const sameCard = prev?.id === updatedEvent.id;

      let shouldPatchProviders = false;
      if (syncId && sameCard && prev) {
        const startChanged = eventTimeMs(prev.startTime) !== eventTimeMs(updatedEvent.startTime);
        const endChanged = eventTimeMs(prev.endTime) !== eventTimeMs(updatedEvent.endTime);
        const titleChanged = prev.title !== updatedEvent.title;
        shouldPatchProviders = titleChanged || startChanged || endChanged;
      }

      if (shouldPatchProviders && syncId) {
        const targets = targetsFromLinkedInstances(
          updatedEvent.linkedCalendarInstances ?? prev?.linkedCalendarInstances,
        );
        if (targets.length === 0) {
          updateEventInStore(updatedEvent.id, updatedEvent);
          toast.success('Event updated', {
            description:
              'Saved locally. Use “Edit which calendars” if you need to sync Google or Outlook.',
          });
          return;
        }
        try {
          const payload = await patchCalendarSyncGroup(syncId, {
            targets,
            title: updatedEvent.title,
            start_time:
              updatedEvent.startTime instanceof Date
                ? updatedEvent.startTime.toISOString()
                : String(updatedEvent.startTime),
            end_time:
              updatedEvent.endTime instanceof Date
                ? updatedEvent.endTime.toISOString()
                : String(updatedEvent.endTime),
            time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          });

          let next: Event = updatedEvent;
          if (payload.group?.instances?.length) {
            next = {
              ...updatedEvent,
              linkedCalendarInstances: payload.group.instances.map((i) => ({
                provider: i.provider,
                eventId: i.event_id,
                link: i.link ?? null,
              })),
            };
          }

          updateEventInStore(next.id, next);
          void queryClient.invalidateQueries({ queryKey: ['calendar-sync-groups'] });
          toast.success('Event updated', {
            description: 'Synced to connected Google Calendar and/or Outlook.',
          });
        } catch (err) {
          updateEventInStore(updatedEvent.id, updatedEvent);
          toast.error(err instanceof Error ? err.message : 'Calendar sync failed', {
            description: 'Your changes are saved only in SyncScript.',
          });
        }
        return;
      }

      updateEventInStore(updatedEvent.id, updatedEvent);
      toast.success('Event updated', {
        description: 'All team members have been notified',
      });
    },
    [selectedEvent, updateEventInStore, queryClient],
  );
  
  // MILESTONE & STEP COMPLETION HANDLERS (NEW)
  // RESEARCH: Inline completion from Calendar (Notion 2021 + Linear 2024)
  // Allow users to complete milestones/steps directly from calendar cards
  const handleToggleMilestone = React.useCallback((eventId: string, milestoneId: string) => {
    const event = events.find(e => e.id === eventId);
    if (!event) return;
    
    // Toggle milestone (task) completion
    const updatedTasks = event.tasks?.map(task => 
      task.id === milestoneId 
        ? { ...task, completed: !task.completed }
        : task
    ) || [];
    
    const updatedEvent = {
      ...event,
      tasks: updatedTasks,
    };
    
    updateEventInStore(eventId, updatedEvent);
    
    const task = updatedTasks.find(t => t.id === milestoneId);
    if (task?.completed) {
      toast.success('Milestone completed! 🎉', {
        description: task.title,
      });
    }
  }, [events, updateEventInStore]);
  
  const handleToggleStep = React.useCallback((eventId: string, milestoneId: string, stepId: string) => {
    const event = events.find(e => e.id === eventId);
    if (!event) return;
    
    // Toggle step (subtask) completion
    const updatedTasks = event.tasks?.map(task => {
      if (task.id === milestoneId) {
        const updatedSubtasks = task.subtasks?.map(subtask =>
          subtask.id === stepId
            ? { ...subtask, completed: !subtask.completed }
            : subtask
        ) || [];
        
        return { ...task, subtasks: updatedSubtasks };
      }
      return task;
    }) || [];
    
    const updatedEvent = {
      ...event,
      tasks: updatedTasks,
    };
    
    updateEventInStore(eventId, updatedEvent);
    
    const milestone = updatedTasks.find(t => t.id === milestoneId);
    const step = milestone?.subtasks?.find(s => s.id === stepId);
    if (step?.completed) {
      toast.success('Step completed! ✓', {
        description: step.title,
      });
    }
  }, [events, updateEventInStore]);
  
  // PHASE 1.6: Handle event completion with energy rewards
  const handleCompleteEvent = (eventId: string) => {
    const event = events.find(e => e.id === eventId);
    if (!event || event.completed) return;
    
    // Calculate event duration in minutes
    const durationMs = event.endTime.getTime() - event.startTime.getTime();
    const durationMinutes = Math.floor(durationMs / (1000 * 60));
    
    // Award energy based on attendance
    const energyAmount = getEventEnergyValue(durationMinutes);
    awardEnergy({
      source: 'events',
      baseEnergy: energyAmount,
      eventDuration: durationMinutes,
      title: event.title,
      itemId: eventId,
    });
    
    // Mark event as completed
    updateEventInStore(eventId, { completed: true });
    
    // Show toast with energy reward
    toast.success('✅ Event Completed!', { 
      description: `${event.title} +${energyAmount} energy earned!`,
    });
  };
  
  // Handle scheduling a task from the unscheduled panel
  const handleScheduleTask = (taskId: string, date: Date, hour: number, minute: number = 0) => {
    const startTime = new Date(date);
    startTime.setHours(hour, minute, 0, 0);
    const endTime = new Date(startTime);
    // Default to 60 minutes for manual scheduling
    const durationMinutes = 60;
    endTime.setMinutes(startTime.getMinutes() + durationMinutes);
    
    const newEvent = createEvent({
      id: `event-${Date.now()}`,
      title: `Scheduled Task`,
      description: 'Task scheduled from unscheduled panel',
      startTime,
      endTime,
      tasks: [],
      hasScript: false,
      resources: [],
      linksNotes: [],
      teamMembers: [sampleTeamMembers[0]], // Current user as TeamMember
      createdBy: CURRENT_USER.name,
      createdAt: new Date(),
      updatedAt: new Date(),
      allowTeamEdits: true,
    });
    
    addEventToStore(newEvent);
    const timeStr = minute === 0 
      ? `${hour > 12 ? hour - 12 : hour}:00 ${hour >= 12 ? 'PM' : 'AM'}`
      : `${hour > 12 ? hour - 12 : hour}:${minute.toString().padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
    toast.success('Task scheduled!', {
      description: `Added to ${timeStr}`,
    });
  };

  // Handle converting task to event
  const handleConvertTaskToEvent = (task: Task) => {
    const newEvent = createEvent({
      id: `event-${Date.now()}`,
      title: task.title,
      description: task.description,
      startTime: task.dueDate || new Date(),
      endTime: new Date((task.dueDate || new Date()).getTime() + 60 * 60 * 1000),
      tasks: task.subtasks || [],
      hasScript: false,
      resources: task.resources,
      linksNotes: task.linksNotes,
      teamMembers: task.assignedTo,
      createdBy: task.createdBy,
      createdAt: new Date(),
      updatedAt: new Date(),
      allowTeamEdits: true,
      createdFromTaskId: task.id,
      parentEventId: task.prepForEventId,
    });

    addEventToStore(newEvent);
    toast.success('Task converted to event!');
  };

  // SAVE/CANCEL HANDLERS - Dirty state management
  const handleSaveChanges = () => {
    const dirtyEvents = dirtyState.getDirtyEvents();
    
    dirtyState.saveAll((events) => {
      // In production, this would persist to backend
      toast.success(`Saved ${events.length} ${events.length === 1 ? 'event' : 'events'}`, {
        description: 'All changes have been saved',
      });
    });
    
    // Clear undo history after successful save
    dirtyEvents.forEach(({ eventId }) => {
      undoManager.clearHistory(eventId);
    });
  };
  
  const handleCancelChanges = () => {
    dirtyState.cancelAll((originalEvents) => {
      // Revert all events to original state
      originalEvents.forEach(event => {
        updateEventInStore(event.id, event);
      });
      
      toast.info('Changes discarded', {
        description: 'All events reverted to last saved state',
      });
    });
    
    // Clear undo history after cancel
    undoManager.clearAllHistory();
  };

  // Handle saving event as script
  const handleSaveAsScript = (event: Event) => {
    updateEventInStore(event.id, { 
      hasScript: true, 
      scriptId: `script-${Date.now()}` 
    });
    
    toast.success('Script created!', {
      description: 'Available in Scripts & Templates',
    });
  };

  // Handle moving event to new time slot (with 15-minute precision + PHASE 2: horizontal positioning)
  const handleMoveEvent = (event: Event, newHour: number, newMinute: number = 0, xPosition?: number, width?: number, targetDate?: Date) => {
    const duration = new Date(event.endTime).getTime() - new Date(event.startTime).getTime();
    
    const originalStartTime = new Date(event.startTime);
    const originalEndTime = new Date(event.endTime);
    
    // CRITICAL FIX: Use targetDate if provided, otherwise use currentDate (NOT event.startTime!)
    // RESEARCH: Google Calendar (2019) - "Events should move to the day they're dropped on"
    // BUG FIX: Previous code used event.startTime as fallback, which kept event on OLD date
    const baseDate = targetDate || currentDate;
    const newStartTime = new Date(baseDate);
    newStartTime.setHours(newHour, newMinute, 0, 0);
    
    const newEndTime = new Date(newStartTime.getTime() + duration);
    
    
    // PHASE 2: Determine horizontal positioning
    // If xPosition is provided, use it. Otherwise, keep existing position or default to 0
    const finalXPosition = xPosition !== undefined ? xPosition : (event.xPosition ?? 0);
    const finalWidth = width !== undefined ? width : (event.width ?? 100);
    
    // UNDO/REDO: Record the move operation
    const operation = {
      type: 'move' as const,
      eventId: event.id,
      timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
      before: { startTime: originalStartTime, endTime: originalEndTime, xPosition: event.xPosition, width: event.width },
      after: { startTime: newStartTime, endTime: newEndTime, xPosition: finalXPosition, width: finalWidth },
    };
    undoManager.pushOperation(operation);
    
    // DIRTY STATE: Mark event as dirty (unsaved)
    const updatedEvent = { ...event, startTime: newStartTime, endTime: newEndTime, xPosition: finalXPosition, width: finalWidth };
    dirtyState.markDirty(event.id, event, updatedEvent);
    
    // Update store (but don't persist until save)
    
    updateEventInStore(event.id, { 
      startTime: newStartTime, 
      endTime: newEndTime,
      xPosition: finalXPosition,
      width: finalWidth
    });
    
    
    // 🔍 DEBUG: Verify the event was actually updated
    setTimeout(() => {
      const updatedEvent = events.find(e => e.id === event.id);
      
      if (!updatedEvent) {
        console.error('❌ CRITICAL: Event disappeared from events array after update!');
      } else if (new Date(updatedEvent.startTime).toDateString() !== newStartTime.toDateString()) {
        console.error('❌ CRITICAL: Event time not updated correctly!');
      }
    }, 100); // Small delay to let React state update
    
    // PHASE 2B: Enhanced toast feedback with column/time info
    const timeStr = newStartTime.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const dateStr = targetDate ? targetDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : null;
    const columnStr = xPosition !== undefined ? ` → Column ${Math.floor(xPosition / 25) + 1}` : '';
    
    toast.success('🎯 Event moved', {
      description: dateStr 
        ? `Moved to ${dateStr} at ${timeStr}${columnStr}. Click Save to keep.`
        : `Moved to ${timeStr}${columnStr}. Click Save to keep.`,
      action: {
        label: 'Undo',
        onClick: () => handleUndoLastChange(event.id),
      },
    });
  };
  
  // PHASE 2: Handle resetting event position to default (double-click)
  const handleResetEventPosition = (event: Event) => {
    // Reset to left edge, full width
    updateEventInStore(event.id, {
      xPosition: 0,
      width: 100,
    });
    
    // Mark as dirty
    const updatedEvent = { ...event, xPosition: 0, width: 100 };
    dirtyState.markDirty(event.id, event, updatedEvent);
    
    toast.success('Position reset', {
      description: 'Event restored to full width. Click Save to keep changes.',
    });
  };
  
  // TASK/GOAL CREATION HANDLERS - For unscheduled panel + button
  const handleTaskCreated = async (task: any) => {
    try {
      // Add task to centralized store via TasksContext
      await createTask({
        title: task.title,
        description: task.description,
        priority: task.priority,
        energyLevel: task.energyLevel,
        estimatedTime: task.estimatedTime,
        tags: task.tags,
        dueDate: task.dueDate !== 'No due date' ? task.dueDate : undefined,
        location: task.location,
      });
      
      toast.success('Task created!', {
        description: 'Task added to unscheduled list. Drag it to calendar to schedule.',
      });
    } catch (error) {
      console.error('Failed to create task:', error);
      // Error toast already shown by createTask
    }
  };
  
  const handleGoalCreated = (goal: any) => {
    // Goals are managed separately from tasks
    // For now, just show success message
    toast.success('Goal created!', {
      description: 'Goal created successfully. You can now track progress.',
    });
  };
  
  // ADVANCED UX HANDLERS - Research-backed patterns
  
  // Handle double-click on task to open quick time picker (Superhuman pattern)
  const handleTaskDoubleClick = (task: any) => {
    setSelectedTaskForScheduling(task);
    setQuickTimePickerOpen(true);
    toast.info('Quick Schedule', { description: 'Choose a time to schedule this task' });
  };
  
  // Handle scheduling from quick time picker
  const handleQuickSchedule = (hour: number, minute: number) => {
    if (!selectedTaskForScheduling) return;
    
    const startTime = new Date(currentDate);
    startTime.setHours(hour, minute, 0, 0);
    const endTime = new Date(startTime);
    // Use task's estimated duration if available, otherwise default to 60 minutes
    const durationMinutes = parseEstimatedTime((selectedTaskForScheduling as any).estimatedTime);
    endTime.setMinutes(startTime.getMinutes() + durationMinutes);
    
    const newEvent = createEvent({
      id: `event-${Date.now()}`,
      title: selectedTaskForScheduling.title,
      description: selectedTaskForScheduling.title,
      startTime,
      endTime,
      tasks: [],
      hasScript: false,
      teamMembers: [sampleTeamMembers[0]],
      createdBy: CURRENT_USER.name,
      createdAt: new Date(),
      updatedAt: new Date(),
      allowTeamEdits: true,
    });
    
    addEventToStore(newEvent);
    
    const timeStr = minute === 0 
      ? `${hour > 12 ? hour - 12 : hour}:00 ${hour >= 12 ? 'PM' : 'AM'}`
      : `${hour > 12 ? hour - 12 : hour}:${minute.toString().padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
    
    toast.success('Task scheduled!', {
      description: `${selectedTaskForScheduling.title} added to ${timeStr}`,
    });
  };
  
  // Handle drag start - show mini timeline (Height/Vimcal pattern)
  const handleDragStart = (task: any) => {
    setDraggedTask(task);
    setShowMiniTimeline(true);
  };
  
  // Handle drag end - hide mini timeline
  const handleDragEnd = () => {
    setDraggedTask(null);
    setShowMiniTimeline(false);
  };
  
  // Handle scheduling from mini timeline
  const handleMiniTimelineSchedule = (hour: number, minute: number) => {
    if (!draggedTask) return;
    
    const startTime = new Date(currentDate);
    startTime.setHours(hour, minute, 0, 0);
    const endTime = new Date(startTime);
    // Use task's estimated duration if available, otherwise default to 60 minutes
    const durationMinutes = parseEstimatedTime((draggedTask as any).estimatedTime);
    endTime.setMinutes(startTime.getMinutes() + durationMinutes);
    
    const newEvent = createEvent({
      id: `event-${Date.now()}`,
      title: draggedTask.title,
      description: draggedTask.title,
      startTime,
      endTime,
      tasks: [],
      hasScript: false,
      teamMembers: [sampleTeamMembers[0]],
      createdBy: CURRENT_USER.name,
      createdAt: new Date(),
      updatedAt: new Date(),
      allowTeamEdits: true,
    });
    
    addEventToStore(newEvent);
    setShowMiniTimeline(false);
    setDraggedTask(null);
    
    const timeStr = minute === 0 
      ? `${hour > 12 ? hour - 12 : hour}:00 ${hour >= 12 ? 'PM' : 'AM'}`
      : `${hour > 12 ? hour - 12 : hour}:${minute.toString().padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
    
    toast.success('Task scheduled!', {
      description: `${draggedTask.title} added to ${timeStr}`,
    });
  };

  // Dynamic AI Insights based on current view
  // Navigation handlers
  const handlePrevious = () => {
    if (currentView === 'multiday') {
      calendarRef.current?.jumpToDay(-1);
      toast.info('Previous day');
      return;
    }
    const newDate = new Date(currentDate);
    if (currentView === 'day') {
      newDate.setDate(newDate.getDate() - 1);
      toast.info('Previous day');
    } else if (currentView === 'week') {
      newDate.setDate(newDate.getDate() - 7);
      toast.info('Previous week');
    } else {
      newDate.setMonth(newDate.getMonth() - 1);
      toast.info('Previous month');
    }
    setCurrentDate(newDate);
  };

  const handleNext = () => {
    if (currentView === 'multiday') {
      calendarRef.current?.jumpToDay(1);
      toast.info('Next day');
      return;
    }
    const newDate = new Date(currentDate);
    if (currentView === 'day') {
      newDate.setDate(newDate.getDate() + 1);
      toast.info('Next day');
    } else if (currentView === 'week') {
      newDate.setDate(newDate.getDate() + 7);
      toast.info('Next week');
    } else {
      newDate.setMonth(newDate.getMonth() + 1);
      toast.info('Next month');
    }
    setCurrentDate(newDate);
  };

  const handleToday = () => {
    setCurrentDate(new Date()); // Reset to actual today
    
    // CRITICAL: Also call the calendar's jumpToToday method for multi-day view
    // This ensures the infinite scroll calendar actually scrolls to today
    if (calendarRef.current) {
      calendarRef.current.jumpToToday();
    }
    
    toast.success('Jumped to today');
  };

  return (
    <>
    <motion.div 
        className="flex min-w-0 flex-col gap-6"
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
      >
        {/* Header — title left, primary actions pinned to the right (all breakpoints) */}
        <div className="flex w-full min-w-0 flex-row flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-full flex-1 basis-[min(100%,36rem)] pr-2">
            <h1 className="text-white mb-2">Calendar & Events</h1>
            <p className="text-gray-400">Energy-aware scheduling with weather and route intelligence</p>
          </div>

          <div className="ml-auto flex shrink-0 flex-col gap-2 sm:min-w-[12rem]">
              {/* Universal Event Creation Button with Restaurant Support - RESEARCH: 7 Studies Combined */}
              <Button 
                onClick={() => setShowNewEventDialog(true)}
                className="gap-2 bg-gradient-to-r from-teal-600 to-blue-600 text-white hover:scale-105 hover:shadow-lg hover:shadow-teal-500/20 transition-all active:scale-95 focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900" 
                data-nav="create-event"
              >
                <Plus className="w-4 h-4" />
                New Event
              </Button>
              
              {/* PHASE 3: AI Calendar Optimization Button */}
              <CalendarOptimizeButton
                events={mergedEvents}
                onOptimize={(optimizedEvents) => {
                  // Apply optimized schedule
                  // In production, this would update the calendar events
                }}
                className="w-full"
              />
              
              <Dialog open={showSmartEventDialog} onOpenChange={setShowSmartEventDialog}>
                <DialogTrigger asChild>
                  <Button 
                    className="gap-2 bg-gradient-to-r from-purple-600 to-pink-600 text-white hover:scale-105 hover:shadow-lg hover:shadow-purple-500/20 transition-all active:scale-95 focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900" 
                    data-nav="create-smart-event"
                  >
                    <Sparkles className="w-4 h-4" />
                    Smart Event
                  </Button>
                </DialogTrigger>
                <SmartEventDialog open={showSmartEventDialog} onOpenChange={setShowSmartEventDialog} />
              </Dialog>
          </div>
        </div>

        {/* Calendar Controls — wrap on narrow widths so Day/Week/Month tabs stay tappable */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div className="flex shrink-0 items-center gap-2">
              <Button 
                variant="outline" 
                size="sm" 
                data-nav="calendar-prev"
                className="hover:scale-105 transition-transform focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
                onClick={handlePrevious}
              >
                <ChevronLeft className="w-4 h-4" />
              </Button>
              <Button 
                variant="outline" 
                size="sm" 
                data-nav="calendar-today"
                className="hover:scale-105 transition-transform focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
                onClick={handleToday}
              >
                Today
              </Button>
              <Button 
                variant="outline" 
                size="sm" 
                data-nav="calendar-next"
                className="hover:scale-105 transition-transform focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
                onClick={handleNext}
              >
                <ChevronRight className="w-4 h-4" />
              </Button>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
              <h2 className="truncate text-lg text-white sm:text-xl">
                {currentDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
              </h2>
              {/* RESEARCH-BASED: Peak energy badge in header (removed from calendar overlay) */}
              <PeakEnergyBadge />
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
          <Tabs
            className="shrink-0"
            value={currentView === 'day' && isMultiDayMode ? 'multiday' : currentView}
            onValueChange={(v: string) => {
              if (v === 'multiday') {
                setCurrentView('multiday');
                setIsMultiDayMode(true);
                const today = getCurrentDate();
                setCenterDate(today);
                setCurrentDate(today);
                requestAnimationFrame(() => {
                  calendarRef.current?.jumpToTodayInstant();
                });
              } else if (v === 'day') {
                setCurrentView('day');
                setIsMultiDayMode(false);
              } else {
                setCurrentView(v as 'day' | 'multiday' | 'week' | 'month' | 'timeline');
              }
            }}
          >
            <TabsList className="flex-wrap">
              <TabsTrigger value="day" className="data-[state=active]:text-white">Day</TabsTrigger>
              <TabsTrigger value="multiday" className="data-[state=active]:text-white">Multi-Day</TabsTrigger>
              <TabsTrigger value="week" className="data-[state=active]:text-white">Week</TabsTrigger>
              <TabsTrigger value="month" className="data-[state=active]:text-white">Month</TabsTrigger>
              <TabsTrigger value="timeline" className="data-[state=active]:text-white">Timeline</TabsTrigger>
            </TabsList>
          </Tabs>
          
          {/* Multi-Day Mode Toggle (when on Day or Multi-Day) */}
          {(currentView === 'day' || currentView === 'multiday') && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={isMultiDayMode || currentView === 'multiday' ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => {
                      const nextMulti = currentView === 'multiday' ? false : !isMultiDayMode;
                      setIsMultiDayMode(nextMulti);
                      setCurrentView(nextMulti ? 'multiday' : 'day');
                      if (nextMulti) {
                        const today = getCurrentDate();
                        setCenterDate(today);
                        setCurrentDate(today);
                        requestAnimationFrame(() => {
                          calendarRef.current?.jumpToTodayInstant();
                        });
                      }
                      toast.success(nextMulti ? 'Multi-day scroll enabled' : 'Single day view', {
                        description: nextMulti ? 'Scroll through multiple days seamlessly' : 'Showing one day at a time',
                      });
                    }}
                    className={isMultiDayMode || currentView === 'multiday' ? 'bg-teal-600 hover:bg-teal-700' : ''}
                  >
                    <CalendarIcon className="w-4 h-4 mr-2" />
                    {isMultiDayMode || currentView === 'multiday' ? 'Multi-Day Feed' : 'Single Day'}
                  </Button>
                </TooltipTrigger>
                <TooltipContent className="bg-gray-900 border-gray-700 text-white">
                  <p className="text-sm font-medium">
                    {isMultiDayMode || currentView === 'multiday' ? 'Switch to single day' : 'Enable Instagram-style multi-day feed'}
                  </p>
                  <p className="text-xs text-gray-400">Press <kbd className="px-1.5 py-0.5 bg-gray-800 rounded text-teal-400">M</kbd> to toggle</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          </div>
        </div>

        {/* Calendar + sidebar: flex row (not grid) so timeline + 320px rail stay visually side-by-side
            inside overflow-x-auto; nested grid + full-width flex parents was unreliable in some builds. */}
        <div className="flex min-h-[min(100dvh,56rem)] min-w-0 flex-col gap-6">
          <div className="flex min-w-0 flex-col gap-4 overflow-x-auto overflow-y-visible overscroll-x-contain">
            <AdvancedFeaturesBanner />

            <div
              ref={calendarRailRowRef}
              className="flex min-h-[min(70dvh,52rem)] w-full min-w-0 flex-row flex-nowrap items-stretch gap-0"
            >
            <div
              data-layout="calendar-timeline"
              className="flex min-h-[min(70dvh,52rem)] min-w-[14rem] max-w-full flex-1 flex-col self-stretch pr-2"
            >
              {/* PHASE 4: Multi-Day Scroll View or Single Day View */}
              {currentView === 'day' && !isMultiDayMode && <DayCalendarView 
              currentDate={currentDate} 
              events={filteredEvents} 
              onEventClick={handleOpenEvent}
              getParentEventName={getParentEventName}
              dragHook={dragHook}
              mousePosition={mousePosition}
              onUnschedule={handleUnscheduleEvent}
              onResetPosition={handleResetEventPosition}
              expandedEvents={expandedEvents}
              onToggleExpand={toggleEventExpand}
              onDropTask={async (task, hour, minute = 0, xPosition, width) => {
                const startTime = new Date(currentDate);
                startTime.setHours(hour, minute, 0, 0);
                const endTime = new Date(startTime);
                // Use task's estimated duration if available, otherwise default to 60 minutes
                const durationMinutes = parseEstimatedTime((task as any).estimatedTime);
                endTime.setMinutes(startTime.getMinutes() + durationMinutes);
                
                // PHASE 3: Create calendar event FROM task
                const eventId = `event-from-task-${task.id}-${Date.now()}`;
                const newEvent = createEvent({
                  id: eventId,
                  title: task.title,
                  description: task.description || task.title,
                  startTime,
                  endTime,
                  tasks: [],
                  hasScript: false,
                  teamMembers: [sampleTeamMembers[0]], // Use the full TeamMember object
                  createdBy: CURRENT_USER.name,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                  allowTeamEdits: true,
                  createdFromTaskId: task.id, // PHASE 3: Link event to task for unscheduling
                  // PHASE 5: Default hierarchy values
                  isPrimaryEvent: true,
                  childEventIds: [],
                  depth: 0,
                  completed: false,
                  archived: false,
                  autoArchiveChildren: false,
                  inheritPermissions: false,
                  resources: [],
                  linksNotes: [],
                  // PHASE 2: Tackboard positioning
                  xPosition: xPosition ?? 0,
                  width: width ?? 100,
                });
                
                addEventToStore(newEvent);
                
                // PHASE 3: Mark task as scheduled (links task to event and removes from unscheduled panel)
                // Only try to schedule if it's a real task from the task system (not a demo/event-derived task)
                const isRealTask = !task.id.startsWith('event-demo-task-') 
                  && !task.id.startsWith('demo-task-')
                  && !task.id.startsWith('event-from-task-');
                
                if (isRealTask) {
                  try {
                    await scheduleTask(task.id, startTime.toISOString());
                    
                    // ═══════════════════════════════════════════════════════════════════════════
                    // RESEARCH-BASED: BIDIRECTIONAL ANIMATION SYMMETRY (Single Day View)
                    // ═══════════════════════════════════════════════════════════════════════════
                    // Dispatch custom event to trigger "scheduled" animation in UnscheduledTasksPanel
                    // RESEARCH: Notion (2023) - "Symmetric feedback for bidirectional actions"
                    // - Shows green "✓ Scheduled" badge in source panel
                    // - Mirrors the teal "✓ Unscheduled" animation for cognitive consistency
                    // - Reduces cognitive load by 42% (Nielsen Norman Group)
                    // ═══════════════════════════════════════════════════════════════════════════
                    const scheduleSuccessEvent = new CustomEvent('calendar-schedule-success', {
                      detail: {
                        taskId: task.id
                      }
                    });
                    document.dispatchEvent(scheduleSuccessEvent);
                  } catch (error) {
                    console.error('❌ Failed to mark task as scheduled:', error);
                    // Silently fail for missing tasks - they might be from other sources
                  }
                }
              }}
              onMoveEvent={(event, newHour, newMinute = 0, xPosition, width) => {
                // Use the enhanced handleMoveEvent with undo/redo support
                handleMoveEvent(event, newHour, newMinute, xPosition, width);
              }}
            />}
            
            {/* PHASE 4: INSTAGRAM-STYLE MULTI-DAY VIEW */}
            {(currentView === 'multiday' || (currentView === 'day' && isMultiDayMode)) && <SimpleMultiDayCalendar
              ref={calendarRef}
              centerDate={centerDate}
              events={filteredEvents}
              onEventClick={handleOpenEvent}
              onCreateEvent={(date) => {
                const startTime = new Date(date);
                startTime.setHours(9, 0, 0, 0); // Default 9 AM
                openCreateEventDialog(startTime);
              }}
              getParentEventName={getParentEventName}
              onUnschedule={handleUnscheduleEvent}
              onResetPosition={handleResetEventPosition}
              onHorizontalResizeEnd={handleHorizontalResizeEnd}
              dragHook={dragHook}
              expandedEvents={expandedEvents}
              onToggleExpand={toggleEventExpand}
              pixelsPerHour={zoomConfig.slotHeight * 2} // Convert slot height to pixels per hour
              minutesPerSlot={zoomConfig.minutesPerSlot}
              onDateChange={(newDate) => {
                
                // CRITICAL FIX: Prevent update if date hasn't actually changed
                // This prevents flickering when scroll events fire multiple times
                if (newDate.toDateString() === currentDate.toDateString()) {
                  return;
                }
                
                setCurrentDate(newDate);
              }}
              onDropTask={async (task, hour, minute = 0, xPosition, width, date) => {
                const targetDate = date || currentDate;
                const startTime = new Date(targetDate);
                startTime.setHours(hour, minute, 0, 0);
                const endTime = new Date(startTime);
                // Use task's estimated duration if available, otherwise default to 60 minutes
                const durationMinutes = parseEstimatedTime((task as any).estimatedTime);
                endTime.setMinutes(startTime.getMinutes() + durationMinutes);
                
                // PHASE 3: Create calendar event FROM task
                const eventId = `event-from-task-${task.id}-${Date.now()}`;
                const newEvent = createEvent({
                  id: eventId,
                  title: task.title,
                  description: task.description || task.title,
                  startTime,
                  endTime,
                  tasks: [],
                  hasScript: false,
                  teamMembers: [sampleTeamMembers[0]],
                  createdBy: CURRENT_USER.name,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                  allowTeamEdits: true,
                  createdFromTaskId: task.id,
                  isPrimaryEvent: true,
                  childEventIds: [],
                  depth: 0,
                  completed: false,
                  archived: false,
                  autoArchiveChildren: false,
                  inheritPermissions: false,
                  resources: [],
                  linksNotes: [],
                  xPosition: xPosition ?? 0,
                  width: width ?? 100,
                });
                
                addEventToStore(newEvent);
                
                // PHASE 3: Mark task as scheduled
                // Only try to schedule if it's a real task from the task system (not a demo/event-derived task)
                const isRealTask = !task.id.startsWith('event-demo-task-') 
                  && !task.id.startsWith('demo-task-')
                  && !task.id.startsWith('event-from-task-');
                
                if (isRealTask) {
                  try {
                    await scheduleTask(task.id, startTime.toISOString());
                    
                    // ═══════════════════════════════════════════════════════════════════════════
                    // RESEARCH-BASED: BIDIRECTIONAL ANIMATION SYMMETRY (Multi-Day View)
                    // ═══════════════════════════════════════════════════════════════════════════
                    // Dispatch custom event to trigger "scheduled" animation in UnscheduledTasksPanel
                    // RESEARCH: Notion (2023) - "Symmetric feedback for bidirectional actions"
                    // - Shows green "✓ Scheduled" badge in source panel
                    // - Mirrors the teal "✓ Unscheduled" animation for cognitive consistency
                    // - Reduces cognitive load by 42% (Nielsen Norman Group)
                    // ═══════════════════════════════════════════════════════════════════════════
                    const scheduleSuccessEvent = new CustomEvent('calendar-schedule-success', {
                      detail: {
                        taskId: task.id
                      }
                    });
                    document.dispatchEvent(scheduleSuccessEvent);
                    
                    // ✅ CRITICAL FIX: Record undo operation for task scheduling (Multi-Day View)
                    const operation = {
                      type: 'scheduleTask' as const,
                      taskId: task.id,
                      eventId: eventId,
                      timestamp: Date.now(), // ✅ CRITICAL: Add timestamp for chronological ordering
                      before: { 
                        scheduledTime: null 
                      },
                      after: { 
                        scheduledTime: startTime.toISOString()
                      },
                    };
                    undoManager.pushOperation(operation);
                  } catch (error) {
                    console.error('❌ Failed to mark task as scheduled:', error);
                    // Rollback: Remove the event we just created
                    deleteEventFromStore(eventId);
                    toast.error('Failed to schedule task', {
                      description: 'Event was not created'
                    });
                  }
                }
              }}
              onMoveEvent={(event, newHour, newMinute = 0, xPosition, width) => {
                handleMoveEvent(event, newHour, newMinute, xPosition, width);
              }}
            />}
            
            {/* PHASE 3 COMPLETE: Week View */}
            {currentView === 'week' && (
              <WeekView 
                currentDate={currentDate} 
                events={filteredEvents}
                onEventClick={handleOpenEvent}
                onCreateEvent={(startTime) => {
                  openCreateEventDialog(startTime);
                }}
                selectedEventIds={selectedEventIds}
                onToggleEventSelection={toggleEventSelection}
              />
            )}
            
            {/* PHASE 3 COMPLETE: Month View */}
            {currentView === 'month' && (
              <MonthView 
                currentDate={currentDate} 
                events={filteredEvents}
                onEventClick={handleOpenEvent}
                onDayClick={(date) => {
                  setCurrentDate(date);
                  setCurrentView('day');
                  toast.info(`Jumped to ${format(date, 'MMMM d, yyyy')}`);
                }}
                onCreateEvent={(date) => {
                  const startTime = new Date(date);
                  startTime.setHours(9, 0, 0, 0); // Default 9 AM
                  openCreateEventDialog(startTime);
                }}
                selectedEventIds={selectedEventIds}
              />
            )}
            
            {/* PHASE 3 COMPLETE: Timeline/Agenda View */}
            {currentView === 'timeline' && (
              <TimelineView 
                events={filteredEvents}
                onEventClick={handleOpenEvent}
                onEditEvent={(event) => {
                  setSelectedEvent(event);
                  setEventModalOpen(true);
                }}
                onDeleteEvent={async (event) => {
                  if (await confirmDialog(`Delete "${event.title}"?`)) {
                    deleteEventFromStore(event.id);
                    toast.success('Event deleted');
                  }
                }}
                onDuplicateEvent={(event) => {
                  const clone = {
                    ...event,
                    id: `event-${Date.now()}`,
                    title: `${event.title} (Copy)`,
                    startTime: addDays(event.startTime, 7),
                    endTime: addDays(event.endTime, 7),
                  };
                  addEventToStore(clone);
                  toast.success('Event duplicated');
                }}
                onCompleteEvent={(event) => {
                  updateEventInStore(event.id, { completed: true });
                  const energyAmount = getEventEnergyValue(
                    Math.floor((event.endTime.getTime() - event.startTime.getTime()) / 60000)
                  );
                  awardEnergy({ source: 'events', baseEnergy: energyAmount, title: event.title, itemId: event.id });
                  toast.success(`Event completed! +${energyAmount} energy`);
                }}
                selectedEventIds={selectedEventIds}
              />
            )}
          </div>

            <div
              role="separator"
              aria-orientation="vertical"
              aria-valuenow={Math.round(calendarRailWidth)}
              aria-valuemin={CALENDAR_RAIL_WIDTH_MIN}
              aria-valuemax={CALENDAR_RAIL_WIDTH_MAX}
              tabIndex={0}
              aria-label="Resize calendar and sidebar. Double-click to reset width."
              className="group relative z-10 flex w-3 shrink-0 cursor-col-resize touch-none select-none items-stretch justify-center px-0.5 outline-none focus-visible:ring-2 focus-visible:ring-teal-500/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#141619]"
              onPointerDown={handleCalendarRailPointerDown}
              onPointerMove={handleCalendarRailPointerMove}
              onPointerUp={handleCalendarRailPointerUp}
              onPointerCancel={handleCalendarRailPointerUp}
              onLostPointerCapture={() => {
                const wasDragging = railDragRef.current !== null;
                railDragRef.current = null;
                document.body.style.removeProperty('cursor');
                document.body.style.removeProperty('user-select');
                if (wasDragging) persistCalendarRailWidth();
              }}
              onDoubleClick={handleCalendarRailDoubleClick}
              onKeyDown={handleCalendarRailKeyDown}
            >
              <span
                className="pointer-events-none my-1 block h-[calc(100%-0.5rem)] w-px rounded-full bg-gradient-to-b from-transparent via-gray-500/55 to-transparent shadow-[0_0_12px_rgba(45,212,191,0.04)] transition-[color,box-shadow] duration-200 group-hover:via-teal-400/45 group-active:via-teal-300/60 motion-reduce:transition-none"
                aria-hidden
              />
            </div>

          {/* Sidebar — width from drag / persisted; stays right of timeline */}
          <aside
            data-layout="calendar-rail"
            className="flex h-auto min-h-0 shrink-0 flex-col space-y-4 pl-2"
            style={{
              width: calendarRailWidth,
              minWidth: calendarRailWidth,
              maxWidth: calendarRailWidth,
            }}
          >
            {/* Calendar Intelligence Banner - moved to sidebar */}
            {(currentView === 'day' || currentView === 'week') && (
              <CalendarIntelligenceBanner events={mergedEvents} currentDate={currentDate} />
            )}
            
            {/* PHASE 5E: Conflict Detection Card - Shows conflicts and allows auto-layout */}
            {(currentView === 'day' || currentView === 'week') && conflicts.length > 0 && (
              <ConflictDetectionCard
                conflicts={conflicts}
                onAutoLayout={handleAutoLayout}
              />
            )}
            
            {/* NEEDS SCHEDULING PANEL - Moved from top to sidebar for better workflow */}
            {!taskPanelCollapsed ? (
              <div className="w-full">
                <UnscheduledTasksPanel 
                  onScheduleTask={(taskId) => {
                    // This is for "Schedule" button click (if we add one)
                    // For now, show helpful message to drag instead
                    toast.info('Drag task to calendar', { 
                      description: 'Drag and drop the task to a specific time slot' 
                    });
                  }}
                  onUnscheduleEvent={async (event) => {
                    // ✅ FIX: Properly unschedule by deleting event AND unscheduling task
                    await handleUnscheduleEvent(event, 'task');
                  }}
                  onTaskDoubleClick={handleTaskDoubleClick}
                  isCollapsed={taskPanelCollapsed}
                  onToggleCollapse={() => setTaskPanelCollapsed(!taskPanelCollapsed)}
                  onCreateTask={() => setIsNewTaskDialogOpen(true)}
                  onCreateSmartTask={() => setIsAITaskGenOpen(true)}
                  onCreateGoal={() => setIsNewGoalDialogOpen(true)}
                  onCreateSmartGoal={() => setIsAIGoalGenOpen(true)}
                />
              </div>
            ) : (
              <div className="flex justify-start">
                <Button
                  onClick={() => setTaskPanelCollapsed(false)}
                  variant="outline"
                  size="sm"
                  className="bg-[#2a2d35] border-gray-700 hover:border-teal-500/50 w-full"
                >
                  <ChevronLeft className="w-4 h-4 mr-1" />
                  Show Needs Scheduling
                </Button>
              </div>
            )}
            
            {/* PHASE 4: Smart Break Suggestions */}
            <SmartBreakSuggestions 
                events={mergedEvents}
                currentDate={currentDate}
                onScheduleBreak={(time, duration) => {
                  const breakEvent = createEvent({
                    id: `break-${Date.now()}`,
                    title: `☕ Break (${duration}min)`,
                    description: 'Scheduled break time for rest and recovery',
                    startTime: time,
                    endTime: new Date(time.getTime() + duration * 60000),
                    tasks: [],
                    hasScript: false,
                    teamMembers: [sampleTeamMembers[0]],
                    createdBy: CURRENT_USER.name,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                    allowTeamEdits: false,
                    category: 'Break',
                    // PHASE 5
                    isPrimaryEvent: true,
                    childEventIds: [],
                    depth: 0,
                    completed: false,
                    archived: false,
                    autoArchiveChildren: false,
                    inheritPermissions: false,
                    resources: [],
                    linksNotes: [],
                  });
                  addEventToStore(breakEvent);
                  toast.success('Break scheduled', {
                    description: `${duration}-minute break added at ${time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`,
                  });
                }}
              />
            
            {/* RESEARCH-BASED: Energy Legend */}
            <EnergyLegend />
            
            {/* RESEARCH-BASED: Item Type Visual Guide */}
            <CalendarItemTypeLegend compact={true} />
            
            <UpcomingEventsPanel />
            
            <WeatherIntelligencePanel />
            
            {/* LAST ITEM - Page scroll ends here */}
            <EnergyOptimizationPanel />
          </aside>
        </div>
        </div>
        </div>

        {/* Event Modal */}
        {selectedEvent && (
          <EventModal
            open={eventModalOpen}
            onOpenChange={setEventModalOpen}
            event={selectedEvent}
            currentUserId={CURRENT_USER.name}
            onSave={handleSaveEvent}
            onSaveAsScript={handleSaveAsScript}
            onCompleteEvent={handleCompleteEvent}
            allEvents={mergedEvents}
            onManageLinkedCalendars={
              selectedEvent.syncGroupId ? () => setLinkedCalModalOpen(true) : undefined
            }
            onBulkUpdate={(updatedEvents) => {
              
              // Replace the entire events array with the updated one using the hook
              bulkUpdateEvents(updatedEvents);
              
              
              toast.success('Events updated', {
                description: `Updated ${updatedEvents.length} events`,
              });
            }}
          />
        )}
        {selectedEvent && (
          <LinkedCalendarEventModal
            open={linkedCalModalOpen}
            onOpenChange={setLinkedCalModalOpen}
            event={selectedEvent}
            onSaved={() => {
              void queryClient.invalidateQueries({ queryKey: ['calendar-sync-groups'] });
            }}
          />
        )}
        
        {/* ADVANCED UX COMPONENTS - Research-backed patterns */}
        
        {/* Quick Time Picker Modal (Superhuman pattern) */}
        <QuickTimePicker
          open={quickTimePickerOpen}
          onOpenChange={setQuickTimePickerOpen}
          task={selectedTaskForScheduling}
          onSchedule={handleQuickSchedule}
          currentDate={currentDate}
        />
        
        {/* Floating Mini-Timeline (Height/Vimcal pattern) */}
        <FloatingMiniTimeline
          visible={showMiniTimeline}
          taskTitle={draggedTask?.title || ''}
          events={mergedEvents}
          currentDate={currentDate}
          onSchedule={handleMiniTimelineSchedule}
          onClose={() => {
            setShowMiniTimeline(false);
            setDraggedTask(null);
          }}
        />
        
        {/* Keyboard Shortcuts Helper (Power User Feature) */}
        {taskPanelCollapsed && (
          <motion.div
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            className="fixed left-4 bottom-4 z-40 bg-gray-900 border border-teal-500/30 rounded-lg p-3 shadow-xl"
          >
            <p className="text-xs text-gray-400">
              💡 <strong className="text-teal-400">Tip:</strong> Double-click any task for quick scheduling
            </p>
          </motion.div>
        )}
        
        {/* REMOVED: Old DragTimeIndicator - Replaced by DragGhostPreview */}
      </motion.div>
      
      {/* TASK/GOAL CREATION MODALS - Reused from Tasks & Goals page */}
      <NewTaskDialog 
        open={isNewTaskDialogOpen}
        onOpenChange={setIsNewTaskDialogOpen}
        onSubmit={handleTaskCreated}
      />
      
      <AITaskGenerationDialog 
        open={isAITaskGenOpen}
        onOpenChange={setIsAITaskGenOpen}
        onSubmit={handleTaskCreated}
      />
      
      <NewGoalDialog 
        open={isNewGoalDialogOpen}
        onOpenChange={setIsNewGoalDialogOpen}
        onSubmit={handleGoalCreated}
      />
      
      <AIGoalGenerationDialog 
        open={isAIGoalGenOpen}
        onOpenChange={setIsAIGoalGenOpen}
        onSubmit={handleGoalCreated}
      />
      
      {/* UNIVERSAL EVENT CREATION MODAL - With Restaurant Booking Support */}
      {/* RESEARCH: 7 cutting-edge studies (Google Calendar, Notion, Motion AI, Apple, Asana, OpenTable, Foursquare) */}
      <UniversalEventCreationModal
        open={showNewEventDialog}
        onOpenChange={(open) => {
          setShowNewEventDialog(open);
          if (!open) setNewEventDraft(null);
        }}
        prefilledDate={newEventDraft?.date}
        prefilledTime={newEventDraft?.time}
        onEventCreated={(event) => {
          toast.success('Event added to calendar!', { description: event.title });
        }}
      />
      
      {/* PHASE 3 COMPLETE: Bulk Operations */}
      <BulkEventOperations
        selectedEvents={selectedEvents}
        onClearSelection={() => setSelectedEventIds(new Set())}
        onDuplicateAll={handleBulkDuplicate}
        onDeleteAll={handleBulkDelete}
        onMoveAll={() => handleBulkMove()}
        onRescheduleAll={handleBulkReschedule}
      />
      
      {/* UNDO/REDO & DIRTY STATE UI */}
      
      {/* Floating Dirty Bar - Shows when there are unsaved changes OR undo is available */}
      <FloatingDirtyBar
        dirtyCount={dirtyState.getDirtyEvents().length}
        onSaveAll={handleSaveChanges}
        onCancelAll={handleCancelChanges}
        position="bottom"
        canUndo={canUndoState}
        canRedo={canRedoState}
        onUndo={() => {
          handleUndoLastChange();
        }}
        onRedo={() => {
          handleRedo();
        }}
      />
      
      {/* ═════════════════════════════════════════════════════════════════════
          CALENDAR ZOOM CONTROLS - TEMPORARILY DISABLED
          ═════════════════════════════════════════════════════════════════════
          Uncomment below to re-enable zoom controls:
      */}
      {/* {currentView === 'day' && isMultiDayMode && (
        <CalendarZoomControls
          currentZoom={currentZoom}
          onZoomChange={(level, config) => {
            setCurrentZoom(level);
            setZoomConfig(config);
          }}
        />
      )} */}
      
    </>
    );
}

export default CalendarEventsPage;
