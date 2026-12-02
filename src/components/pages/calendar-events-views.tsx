/**
 * CalendarEventsPage view components — day view wrapper + right-rail panels
 * (upcoming events, weather intelligence, energy optimization). Extracted
 * from CalendarEventsPage.tsx; the legacy Weekly/Month/Timeline/EventCard
 * views were dead code (superseded by calendar/WeekView|MonthView|
 * TimelineView + PrecisionDayView) and removed.
 */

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


export function DayCalendarView({ currentDate, events, onEventClick, onDropTask, onMoveEvent, getParentEventName, dragHook, mousePosition, onUnschedule, onResetPosition, expandedEvents, onToggleExpand, onToggleMilestone, onToggleStep }: { 
  currentDate: Date; 
  events: Event[]; 
  onEventClick: (event: Event) => void; 
  onDropTask?: (task: any, hour: number, minute?: number, xPosition?: number, width?: number) => void;
  onMoveEvent?: (event: Event, newHour: number, newMinute?: number, xPosition?: number, width?: number) => void;
  getParentEventName?: (event: Event) => string | undefined; // PHASE 5
  dragHook?: ReturnType<typeof useCalendarDrag>; // PHASE 4A
  mousePosition?: { x: number; y: number }; // PHASE 4A
  onUnschedule?: (event: Event, itemType: 'event' | 'task' | 'goal') => void; // RESEARCH: Unscheduling handler
  onResetPosition?: (event: Event) => void; // PHASE 2: Reset position handler
  expandedEvents: Set<string>; // EXPAND/COLLAPSE: Track expanded events
  onToggleExpand: (eventId: string) => void; // EXPAND/COLLAPSE: Toggle handler
  onToggleMilestone?: (eventId: string, milestoneId: string) => void; // NEW: Milestone completion
  onToggleStep?: (eventId: string, milestoneId: string, stepId: string) => void; // NEW: Step completion
}) {
  // Filter events for the current date
  const dayEvents = events.filter(event => {
    const eventDate = new Date(event.startTime);
    return eventDate.toDateString() === currentDate.toDateString();
  });
  
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-xl border border-gray-800 bg-[#1e2128]">
      {/* Day Header */}
      <div className="border-b border-gray-800 p-4 flex-shrink-0 relative z-[100] bg-[#1e2128]">
        <div className="text-center">
          <div className="text-sm text-gray-400">{dayNames[currentDate.getDay()]}</div>
          <div className="text-2xl text-teal-400">{currentDate.getDate()}</div>
          <div className="text-xs text-gray-500">{monthNames[currentDate.getMonth()]} {currentDate.getFullYear()}</div>
        </div>
      </div>

      {/* SLOT MACHINE EFFECT: Scrollable content with fixed viewport */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto hide-scrollbar scroll-smooth">
        {/* Precision Time Grid with Events */}
        <PrecisionDayView
          events={dayEvents}
          currentDate={currentDate}
          onEventClick={onEventClick}
          getParentEventName={getParentEventName}
          onUnschedule={onUnschedule}
          onDropTask={onDropTask}
          onMoveEvent={onMoveEvent}
          onResetPosition={onResetPosition}
          dragHook={dragHook}
          expandedEvents={expandedEvents}
          onToggleExpand={onToggleExpand}
        />
      </div>
      
      {/* ═══════════════════════════════════════════════════════════════
          VISUAL FEEDBACK DURING DRAG/RESIZE - Clean & Minimal
          ═══════════════════════════════════════════════════════════════
          RESEARCH: Figma (2024) - "Ghost preview is sufficient, no need for badges"
          REMOVED: FloatingTimeBadge - Cluttered UX, ghost shows event already
          REMOVED: FloatingTimeRangeBadge - Event card shows time during resize
          ═══════════════════════════════════════════════════════════════ */}
      
      {/* ✅ KEEP: Ghost Preview during DRAG - Shows full event card */}
      {dragHook && dragHook.isDragging && dragHook.dragState && 
       dragHook.dragState.currentClientX !== null && 
       dragHook.dragState.currentClientY !== null && (
        <DragGhostPreview
          event={dragHook.dragState.item as Event}
          clientX={dragHook.dragState.currentClientX}
          clientY={dragHook.dragState.currentClientY}
          offsetX={dragHook.dragState.dragOffsetX}
          offsetY={dragHook.dragState.dragOffsetY}
        />
      )}
    </div>
  );
}


export function UpcomingEventsPanel() {
  const { profile } = useUserProfile();
  const { events } = useCalendarEvents(); // Use the hook to get all events
  const { data: syncGroupData } = useCalendarSyncGroups();
  const merged = React.useMemo(
    () => mergeLocalEventsWithSyncGroups(events, syncGroupData?.groups),
    [events, syncGroupData?.groups],
  );
  
  // Get upcoming events from hook data
  const now = getCurrentDate(); // Use current application date
  const upcomingEvents = merged
    .filter(event => new Date(event.startTime) > now)
    .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
    .slice(0, 4);

  const getEventTypeIcon = (type?: string) => {
    switch (type) {
      case 'meeting': return Video;
      case 'deadline': return AlertTriangle;
      case 'social': return Users;
      default: return CalendarIcon;
    }
  };

  const getEventTypeBadge = (type?: string) => {
    switch (type) {
      case 'meeting': return { bg: 'bg-blue-600/20', text: 'text-blue-400', label: 'Meeting' };
      case 'deadline': return { bg: 'bg-red-600/20', text: 'text-red-400', label: 'Deadline' };
      case 'social': return { bg: 'bg-amber-600/20', text: 'text-amber-400', label: 'Social' };
      default: return { bg: 'bg-gray-600/20', text: 'text-gray-400', label: 'Event' };
    }
  };

  const getTimeUntil = (eventTime: Date) => {
    const diff = new Date(eventTime).getTime() - now.getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) return `In ${days} day${days > 1 ? 's' : ''}`;
    if (hours > 0) return `In ${hours} hour${hours > 1 ? 's' : ''}`;
    return `In ${minutes} minute${minutes > 1 ? 's' : ''}`;
  };

  return (
    <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5">
      <h3 className="text-white mb-4 flex items-center gap-2">
        <Clock className="w-5 h-5 text-teal-400" />
        Upcoming Events
      </h3>
      <div className="space-y-3">
        {upcomingEvents.map((event) => {
          const TypeIcon = getEventTypeIcon(event.eventType);
          const typeBadge = getEventTypeBadge(event.eventType);
          
          return (
            <div 
              key={event.id}
              className="p-3 bg-gray-800/50 rounded-lg cursor-pointer hover:bg-gray-800 transition-colors"
              data-nav={`upcoming-event-${event.id}`}
            >
              <div className="flex items-start justify-between mb-2">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <TypeIcon className="w-3.5 h-3.5 text-gray-400" />
                    <h4 className="text-white text-sm font-medium">{event.title}</h4>
                  </div>
                  <p className="text-xs text-gray-400">{getTimeUntil(event.startTime)}</p>
                </div>
                {event.eventType === 'deadline' && (
                  <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0" />
                )}
              </div>

              {/* Event Type Badge */}
              <div className="flex items-center gap-2 mb-2">
                <span className={`text-xs ${typeBadge.bg} ${typeBadge.text} rounded px-2 py-0.5`}>
                  {typeBadge.label}
                </span>
                {event.location && event.eventType !== 'deadline' && (
                  <span className="text-xs text-gray-500 flex items-center gap-1">
                    <MapPin className="w-3 h-3" />
                    {event.location}
                  </span>
                )}
              </div>

              {/* RSVP Status */}
              {event.rsvpEnabled && event.rsvpCounts && (
                <div className="flex items-center gap-3 text-xs">
                  <div className="flex items-center gap-1">
                    <div className={`w-2 h-2 rounded-full ${
                      event.userRsvpStatus === 'yes' ? 'bg-green-500' :
                      event.userRsvpStatus === 'maybe' ? 'bg-yellow-500' :
                      event.userRsvpStatus === 'no' ? 'bg-red-500' :
                      'bg-gray-500'
                    }`} />
                    <span className="text-gray-400">
                      You: {event.userRsvpStatus || 'No response'}
                    </span>
                  </div>
                  <div className="text-gray-500">
                    {event.rsvpCounts.yes} Yes • {event.rsvpCounts.maybe} Maybe
                  </div>
                </div>
              )}

              {/* Team Members */}
              {event.teamMembers && event.teamMembers.length > 0 && (
                <div className="flex items-center gap-1 mt-2">
                  <div className="flex -space-x-2">
                    {event.teamMembers.slice(0, 3).map((member) => (
                      member.name === profile.name ? (
                        <UserAvatar
                          key={member.id}
                          name={profile.name}
                          avatar={profile.avatar}
                          size="sm"
                          showStatus={false}
                          className="ring-2 ring-gray-800"
                        />
                      ) : (
                        <AnimatedAvatar
                          key={member.id}
                          name={member.name}
                          image={member.avatar}
                          size={20}
                          className="ring-2 ring-gray-800"
                        />
                      )
                    ))}
                  </div>
                  {event.teamMembers.length > 3 && (
                    <span className="text-xs text-gray-500 ml-1">
                      +{event.teamMembers.length - 3} more
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function WeatherIntelligencePanel() {
  const weatherData = {
    current: {
      temp: '72°F',
      condition: 'Partly Cloudy',
      icon: Cloud,
    },
    upcoming: [
      { time: '12:00 PM', temp: '68°F', condition: 'Light Rain', icon: CloudRain, alert: true },
      { time: '3:00 PM', temp: '70°F', condition: 'Cloudy', icon: Cloud },
      { time: '6:00 PM', temp: '65°F', condition: 'Clear', icon: Sun },
    ],
    alerts: [
      {
        type: 'warning',
        message: 'Light rain expected during lunch meeting',
        suggestion: 'Consider indoor venue or bring umbrella',
      },
    ],
  };

  return (
    <div className="bg-gradient-to-br from-blue-600/10 to-purple-600/10 border border-blue-600/20 rounded-xl p-5">
      <h3 className="text-white mb-4 flex items-center gap-2">
        <Cloud className="w-5 h-5 text-blue-400" />
        Weather Intelligence
      </h3>

      {/* Current Weather */}
      <div className="flex items-center gap-4 mb-4 p-3 bg-gray-900/50 rounded-lg">
        <weatherData.current.icon className="w-10 h-10 text-blue-400" />
        <div>
          <div className="text-2xl text-white">{weatherData.current.temp}</div>
          <div className="text-sm text-gray-400">{weatherData.current.condition}</div>
        </div>
      </div>

      {/* Hourly Forecast */}
      <div className="space-y-2 mb-4">
        {weatherData.upcoming.map((forecast, idx) => (
          <div 
            key={idx}
            className={`flex items-center justify-between p-2 rounded ${
              forecast.alert ? 'bg-yellow-600/10 border border-yellow-600/30' : 'bg-gray-900/30'
            }`}
          >
            <div className="flex items-center gap-2">
              <forecast.icon className={`w-4 h-4 ${forecast.alert ? 'text-yellow-400' : 'text-gray-400'}`} />
              <span className="text-sm text-gray-300">{forecast.time}</span>
            </div>
            <span className="text-sm text-white">{forecast.temp}</span>
          </div>
        ))}
      </div>

      {/* Weather Alerts */}
      {weatherData.alerts.map((alert, idx) => (
        <div key={idx} className="bg-yellow-600/10 border border-yellow-600/30 rounded-lg p-3">
          <div className="flex items-start gap-2 mb-2">
            <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
            <p className="text-sm text-yellow-300">{alert.message}</p>
          </div>
          <p className="text-xs text-gray-400 ml-6">💡 {alert.suggestion}</p>
        </div>
      ))}
    </div>
  );
}

export function EnergyOptimizationPanel() {
  return (
    <div className="bg-[#1e2128] border border-gray-800 rounded-xl p-5 relative">
      <h3 className="text-white mb-4 flex items-center gap-2">
        <Brain className="w-5 h-5 text-teal-400" />
        Energy-Based Scheduling
      </h3>

      <div className="space-y-4">
        {/* Current Energy Status */}
        <div className="p-3 bg-gradient-to-r from-green-600/10 to-teal-600/10 border border-green-600/30 rounded-lg">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm text-gray-300">Current Energy</span>
            <Badge className="bg-green-500/20 text-green-400 border-green-500/30">
              HIGH
            </Badge>
          </div>
          <div className="text-xs text-gray-400">
            Peak productivity time - Schedule important tasks now
          </div>
        </div>

        {/* Energy Forecast */}
        <div className="space-y-2">
          <div className="text-sm text-gray-400 mb-2">Today's Energy Curve</div>
          <div className="flex items-end gap-1 h-20">
            {[85, 90, 88, 75, 60, 45, 50, 65].map((level, idx) => (
              <div key={idx} className="flex-1 flex flex-col justify-end">
                <div 
                  className={`w-full rounded-t transition-all ${
                    level > 70 ? 'bg-green-500/40' : level > 50 ? 'bg-yellow-500/40' : 'bg-red-500/40'
                  }`}
                  style={{ height: `${level}%` }}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-between text-xs text-gray-500">
            <span>8 AM</span>
            <span>12 PM</span>
            <span>4 PM</span>
          </div>
        </div>

        {/* Suggestions */}
        <div className="space-y-2">
          <div className="flex items-start gap-2 p-2 bg-teal-600/10 rounded">
            <Zap className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
            <p className="text-xs text-gray-300">
              Schedule "Deep Work" session now while energy is high
            </p>
          </div>
          <div className="flex items-start gap-2 p-2 bg-yellow-600/10 rounded">
            <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
            <p className="text-xs text-gray-300">
              Post-lunch dip expected - Plan lighter tasks
            </p>
          </div>
        </div>
      </div>
      
      {/* Bottom Indicator - Shows page ends here */}
      <div className="absolute -bottom-3 left-0 right-0 flex justify-center">
        <div className="bg-gray-800/50 backdrop-blur-sm border-t border-gray-700/50 rounded-b-xl px-4 py-1">
          <div className="w-12 h-1 bg-gradient-to-r from-transparent via-gray-600 to-transparent rounded-full"></div>
        </div>
      </div>
    </div>
  );
}


