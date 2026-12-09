export interface HealthResponse {
  status: 'healthy' | 'unhealthy';
  database: 'connected' | 'disconnected';
  dataset_id?: string;
  source_name?: string;
  source_files?: string[];
  is_custom?: boolean;
  date_range?: {
    min: string | null;
    max: string | null;
  };
  categories?: string[];
  llm?: {
    provider: string;
    model: string;
  } | null;
  tables?: {
    transactions: number;
    funds: number;
    nav_points: number;
    holdings: number;
  };
  error?: string;
}

export type BackendConnectionState = 'waking' | 'online' | 'offline';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  isLoading?: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  datasetId: string;
  datasetLabel: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface AskResponse {
  answer?: string;
  dataset_id?: string;
  dataset_updated?: boolean;
  error?: string;
}

export interface NormalizedTransaction {
  id: string;
  date: string;
  merchant: string;
  category: string;
  amount: number;
  currency: string;
  memo: string | null;
  source_file?: string;
}

export interface NormalizedHolding {
  fund_id: string;
  units: number;
  purchase_date: string;
  purchase_nav: number;
}

export interface ParsedSummary {
  total_spend: number;
  net_spend: number;
  date_range: { min: string | null; max: string | null };
  categories: Record<string, number>;
}

export interface ParsedFileOverview {
  name: string;
  format: 'spreadsheet' | 'unstructured';
  transaction_count: number;
  holding_count: number;
  summary: ParsedSummary;
}

export interface ParsedUploadPreview {
  source_name: string;
  source_columns?: string[];
  format: 'spreadsheet' | 'unstructured' | 'mixed';
  transaction_count: number;
  holding_count: number;
  summary: ParsedSummary;
  files?: ParsedFileOverview[];
  preview_rows: NormalizedTransaction[];
  transactions: NormalizedTransaction[];
  holdings: NormalizedHolding[];
  warnings: string[];
}
