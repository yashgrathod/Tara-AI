const SESSION_STORAGE_KEY = 'tara_dataset_id';

export const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '');

export function getActiveDatasetId(): string {
  try {
    return localStorage.getItem(SESSION_STORAGE_KEY) || 'demo';
  } catch {
    return 'demo';
  }
}

export function setActiveDatasetId(datasetId: string): void {
  try {
    if (!datasetId || datasetId === 'demo') {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } else {
      localStorage.setItem(SESSION_STORAGE_KEY, datasetId);
    }
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function buildApiHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'X-Session-Id': getActiveDatasetId(),
    ...extra,
  };
}

export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${normalized}`;
}
