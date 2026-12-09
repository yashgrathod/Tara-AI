import { useState, useCallback } from 'react';
import type { ChatMessage, ChatSession, AskResponse } from '../types';
import { apiUrl, buildApiHeaders, getActiveDatasetId, setActiveDatasetId } from '../utils/api';
import {
  clearStoredHistory,
  createSessionId,
  deleteStoredSession,
  loadChatHistory,
  upsertStoredSession,
} from '../utils/history';

let idCounter = 0;
function makeId(prefix: string) {
  return `${prefix}-${Date.now()}-${++idCounter}`;
}

function isLocalhostHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const json = JSON.parse(text) as { error?: string };
      if (json?.error) {
        return `HTTP ${res.status}: ${json.error}`;
      }
    } catch {
      return `HTTP ${res.status}: ${text.slice(0, 200)}`;
    }
  }
  if (res.status === 502 || res.status === 504) {
    return isLocalhostHost()
      ? `HTTP ${res.status}: Local backend unreachable on port 3000. Run "npm run server".`
      : `HTTP ${res.status}: Backend server is waking up or timed out. Please retry.`;
  }
  return `Server responded with status ${res.status}`;
}

async function fetchAsk(
  question: string,
  historyMessages: { role: 'user' | 'assistant'; content: string }[],
): Promise<AskResponse> {
  const doRequest = () =>
    fetch(apiUrl('/ask'), {
      method: 'POST',
      headers: buildApiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ question, history: historyMessages }),
    });

  let res: Response;
  const local = isLocalhostHost();

  try {
    res = await doRequest();
  } catch (err: unknown) {
    if (!local) {
      await new Promise((r) => setTimeout(r, 3000));
      res = await doRequest();
    } else {
      const msg = err instanceof Error ? err.message : 'Network connection failed';
      throw new Error(
        `Unable to reach local backend (${msg}). Ensure "npm run server" is running.`,
        { cause: err },
      );
    }
  }

  // Only perform transparent cold-start retry in deployed environments when proxy returns empty 502/504
  if (!local && (res.status === 502 || res.status === 504)) {
    const cloneText = await res.clone().text().catch(() => '');
    if (!cloneText.includes('"error"')) {
      await new Promise((r) => setTimeout(r, 3000));
      res = await doRequest();
    }
  }

  if (!res.ok) {
    throw new Error(await readErrorMessage(res));
  }

  return (await res.json()) as AskResponse;
}

export function useChat(
  activeDatasetLabel: string = 'DEMO (sample_a)',
  onDatasetUpdated?: () => Promise<void> | void,
) {
  const [history, setHistory] = useState<ChatSession[]>(() => loadChatHistory());
  const [activeSessionId, setActiveSessionId] = useState<string>(() => createSessionId());
  const [sessionCreatedAt, setSessionCreatedAt] = useState<number>(() => Date.now());
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const persistMessagesToHistory = useCallback(
    (nextMessages: ChatMessage[], sessionId: string, createdAt: number) => {
      const persistable = nextMessages.filter((m) => !m.isLoading);
      const firstUser = persistable.find((m) => m.role === 'user');
      if (!firstUser) return;

      const preview =
        firstUser.content.length > 90
          ? `${firstUser.content.slice(0, 87)}...`
          : firstUser.content;

      const session: ChatSession = {
        id: sessionId,
        title: preview,
        datasetId: getActiveDatasetId(),
        datasetLabel: activeDatasetLabel,
        createdAt,
        updatedAt: Date.now(),
        messages: persistable,
      };
      setHistory(upsertStoredSession(session));
    },
    [activeDatasetLabel],
  );

  const sendMessage = useCallback(
    async (question: string) => {
      if (!question.trim() || isLoading) return;
      setError(null);

      const cleanQuestion = question.trim();
      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        content: cleanQuestion,
        timestamp: Date.now(),
      };
      const loadingId = makeId('loading');
      const loadingMsg: ChatMessage = {
        id: loadingId,
        role: 'system',
        content: 'Querying database & analyzing...',
        timestamp: Date.now(),
        isLoading: true,
      };

      const withUser = [...messages, userMsg];
      setMessages([...withUser, loadingMsg]);
      persistMessagesToHistory(withUser, activeSessionId, sessionCreatedAt);
      setIsLoading(true);

      try {
        const recentHistory = messages
          .filter((m) => !m.isLoading && (m.role === 'user' || m.role === 'assistant'))
          .slice(-6)
          .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

        const data = await fetchAsk(cleanQuestion, recentHistory);
        if (data.dataset_updated && data.dataset_id) {
          setActiveDatasetId(data.dataset_id);
          await onDatasetUpdated?.();
        }
        const answerText = data.answer?.trim() || '_No data returned for this query._';
        const assistantMsg: ChatMessage = {
          id: makeId('assistant'),
          role: 'assistant',
          content: answerText,
          timestamp: Date.now(),
        };
        const finalMessages = [...withUser, assistantMsg];
        setMessages(finalMessages);
        persistMessagesToHistory(finalMessages, activeSessionId, sessionCreatedAt);
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'Network error occurred while reaching the backend.';
        setError(message);
        const errMsg: ChatMessage = {
          id: makeId('error'),
          role: 'system',
          content: `**Error:** ${message}`,
          timestamp: Date.now(),
        };
        const finalMessages = [...withUser, errMsg];
        setMessages(finalMessages);
        persistMessagesToHistory(finalMessages, activeSessionId, sessionCreatedAt);
      } finally {
        setIsLoading(false);
      }
    },
    [isLoading, messages, activeSessionId, sessionCreatedAt, persistMessagesToHistory, onDatasetUpdated],
  );

  const clearError = useCallback(() => setError(null), []);

  const addSystemNotice = useCallback(
    (content: string) => {
      const notice: ChatMessage = {
        id: makeId('notice'),
        role: 'system',
        content,
        timestamp: Date.now(),
      };
      setMessages((prev) => {
        const next = [...prev, notice];
        persistMessagesToHistory(next, activeSessionId, sessionCreatedAt);
        return next;
      });
    },
    [activeSessionId, sessionCreatedAt, persistMessagesToHistory],
  );

  const startNewChat = useCallback(() => {
    if (isLoading) return;
    setError(null);
    setMessages([]);
    setActiveSessionId(createSessionId());
    setSessionCreatedAt(Date.now());
  }, [isLoading]);

  const loadSession = useCallback(
    (sessionId: string) => {
      if (isLoading) return;
      const target = history.find((s) => s.id === sessionId);
      if (!target) return;
      setError(null);
      setActiveSessionId(target.id);
      setSessionCreatedAt(target.createdAt);
      setMessages(target.messages.map((m) => ({ ...m, isLoading: false })));
    },
    [history, isLoading],
  );

  const deleteSession = useCallback(
    (sessionId: string) => {
      const updated = deleteStoredSession(sessionId);
      setHistory(updated);
      if (sessionId === activeSessionId) {
        setError(null);
        setMessages([]);
        setActiveSessionId(createSessionId());
        setSessionCreatedAt(Date.now());
      }
    },
    [activeSessionId],
  );

  const clearAllHistory = useCallback(() => {
    clearStoredHistory();
    setHistory([]);
    setError(null);
    setMessages([]);
    setActiveSessionId(createSessionId());
    setSessionCreatedAt(Date.now());
  }, []);

  const retryLast = useCallback(() => {
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUserMsg) {
      setMessages((prev) =>
        prev.filter(
          (m) =>
            m.id !== prev[prev.length - 1]?.id ||
            prev[prev.length - 1]?.role !== 'system',
        ),
      );
      setError(null);
      void sendMessage(lastUserMsg.content);
    }
  }, [messages, sendMessage]);

  return {
    messages,
    isLoading,
    error,
    history,
    activeSessionId,
    sendMessage,
    clearError,
    retryLast,
    addSystemNotice,
    startNewChat,
    loadSession,
    deleteSession,
    clearAllHistory,
  };
}
