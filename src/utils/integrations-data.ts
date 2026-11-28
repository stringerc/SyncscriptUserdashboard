export interface ImportItem {
  id: string;
  title: string;
  date?: string;
  [key: string]: unknown;
}

export interface IntegrationData {
  id: string;
  name: string;
  icon: string;
  connected: boolean;
  category: string;
  items?: ImportItem[];
}

export const INTEGRATIONS_DATA: IntegrationData[] = [];
