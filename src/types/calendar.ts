export interface CalendarEvent {
  id: string;
  title: string;
  description?: string;
  startTime: Date | string;
  endTime: Date | string;
  [key: string]: unknown;
}

export type Event = CalendarEvent;
