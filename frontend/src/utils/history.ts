import type { ChatSession } from '../types';

const HISTORY_STORAGE_KEY = 'tara_chat_history';
const MAX_STORED_SESSIONS = 50;

export function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `chat_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadChatHistory(): ChatSession[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item.id === 'string' && Array.isArray(item.messages))
      .map((item) => ({
        ...item,
        messages: item.messages.map((m: ChatSession['messages'][number]) => ({
          ...m,
          isLoading: false,
        })),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function saveChatHistory(sessions: ChatSession[]): void {
  try {
    const trimmed = sessions
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_STORED_SESSIONS);
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

export function upsertStoredSession(session: ChatSession): ChatSession[] {
  const existing = loadChatHistory().filter((s) => s.id !== session.id);
  const next = [session, ...existing].slice(0, MAX_STORED_SESSIONS);
  saveChatHistory(next);
  return next;
}

export function deleteStoredSession(sessionId: string): ChatSession[] {
  const next = loadChatHistory().filter((s) => s.id !== sessionId);
  saveChatHistory(next);
  return next;
}

export function clearStoredHistory(): ChatSession[] {
  try {
    localStorage.removeItem(HISTORY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  return [];
}
