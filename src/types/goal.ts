export interface Goal {
  id: string;
  title: string;
  teamId?: string;
  assignee?: string;
  completed?: boolean;
  completedAt?: string | Date;
  [key: string]: unknown;
}
