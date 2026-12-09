import { useState, useCallback } from 'react';
import Sidebar from './components/Sidebar';
import ChatPanel from './components/ChatPanel';
import UploadModal from './components/UploadModal';
import HistoryDrawer from './components/HistoryDrawer';
import { useChat } from './hooks/useChat';
import { useHealth } from './hooks/useHealth';
import { apiUrl, buildApiHeaders, setActiveDatasetId } from './utils/api';
import './App.css';

export default function App() {
  const { health, healthError, connectionState, checkHealth } = useHealth();
  const activeDatasetLabel = health?.is_custom
    ? `CUSTOM (${health.source_name || 'upload'})`
    : `DEMO (${health?.source_name || 'sample_a'})`;

  const {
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
  } = useChat(activeDatasetLabel, checkHealth);

  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const handleDatasetConfirmed = useCallback(
    async (sourceName: string, txCount: number) => {
      setIsUploadOpen(false);
      await checkHealth();
      addSystemNotice(
        `Loaded custom dataset **${sourceName}** (${txCount.toLocaleString()} transactions) into your isolated session.`,
      );
    },
    [checkHealth, addSystemNotice],
  );

  const handleResetDataset = useCallback(async () => {
    setIsResetting(true);
    try {
      await fetch(apiUrl('/dataset/reset'), {
        method: 'POST',
        headers: buildApiHeaders(),
      });
      setActiveDatasetId('demo');
      await checkHealth();
      addSystemNotice('Switched back to the **Demo Dataset** (`sample_a`).');
    } finally {
      setIsResetting(false);
    }
  }, [checkHealth, addSystemNotice]);

  return (
    <div className="app-layout">
      <Sidebar
        onPromptClick={sendMessage}
        disabled={isLoading}
        health={health}
        healthError={healthError}
        connectionState={connectionState}
        onOpenUpload={() => setIsUploadOpen(true)}
        onOpenHistory={() => setIsHistoryOpen(true)}
        historyCount={history.length}
        onResetDataset={handleResetDataset}
        isResetting={isResetting}
      />
      <ChatPanel
        messages={messages}
        isLoading={isLoading}
        error={error}
        historyCount={history.length}
        onSend={sendMessage}
        onRetry={retryLast}
        onClearError={clearError}
        onOpenHistory={() => setIsHistoryOpen(true)}
        onNewChat={startNewChat}
      />
      <UploadModal
        isOpen={isUploadOpen}
        isCustomDataset={Boolean(health?.is_custom)}
        onClose={() => setIsUploadOpen(false)}
        onDatasetConfirmed={handleDatasetConfirmed}
      />
      <HistoryDrawer
        isOpen={isHistoryOpen}
        history={history}
        activeSessionId={activeSessionId}
        onClose={() => setIsHistoryOpen(false)}
        onSelectSession={loadSession}
        onNewChat={startNewChat}
        onDeleteSession={deleteSession}
        onClearAll={clearAllHistory}
      />
    </div>
  );
}
