import { History, Plus, Trash2, X } from 'lucide-react';
import type { ChatSession } from '../types';
import './HistoryDrawer.css';

interface HistoryDrawerProps {
  isOpen: boolean;
  history: ChatSession[];
  activeSessionId: string;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onNewChat: () => void;
  onDeleteSession: (sessionId: string) => void;
  onClearAll: () => void;
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function HistoryDrawer({
  isOpen,
  history,
  activeSessionId,
  onClose,
  onSelectSession,
  onNewChat,
  onDeleteSession,
  onClearAll,
}: HistoryDrawerProps) {
  if (!isOpen) return null;

  return (
    <div className="history-drawer-backdrop" onClick={onClose}>
      <aside
        className="history-drawer"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Conversation History"
      >
        <header className="history-drawer-header">
          <div className="history-header-title-wrap">
            <p className="history-eyebrow">LOCAL ARCHIVE</p>
            <h2 className="history-title">
              <History size={14} strokeWidth={2} /> CHAT HISTORY ({history.length})
            </h2>
          </div>
          <button className="history-close-btn" onClick={onClose} aria-label="Close history">
            <X size={16} />
          </button>
        </header>

        <div className="history-toolbar">
          <button
            className="history-action-btn primary"
            onClick={() => {
              onNewChat();
              onClose();
            }}
            id="history-new-chat-btn"
          >
            <Plus size={12} /> NEW CHAT
          </button>
          <button
            className="history-action-btn secondary"
            onClick={onClearAll}
            disabled={history.length === 0}
            id="history-clear-all-btn"
          >
            <Trash2 size={12} /> CLEAR ALL
          </button>
        </div>

        <div className="history-list">
          {history.length === 0 ? (
            <div className="history-empty">
              <p className="history-empty-title">NO SAVED CONVERSATIONS</p>
              <p className="history-empty-desc">
                Your queries and responses are automatically archived here as you chat.
              </p>
            </div>
          ) : (
            history.map((session) => {
              const isActive = session.id === activeSessionId;
              return (
                <div
                  key={session.id}
                  className={`history-item ${isActive ? 'active' : ''}`}
                  onClick={() => {
                    onSelectSession(session.id);
                    onClose();
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSession(session.id);
                      onClose();
                    }
                  }}
                >
                  <div className="history-item-top">
                    <span className="history-dataset-tag">{session.datasetLabel}</span>
                    <div className="history-item-meta">
                      {isActive && <span className="history-active-tag">ACTIVE</span>}
                      <span className="history-time">{formatTimestamp(session.updatedAt)}</span>
                      <button
                        className="history-delete-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSession(session.id);
                        }}
                        aria-label={`Delete conversation ${session.title}`}
                        title="Delete conversation"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <p className="history-item-preview">{session.title}</p>
                  <p className="history-item-count">
                    {session.messages.length} {session.messages.length === 1 ? 'MSG' : 'MSGS'}
                  </p>
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
