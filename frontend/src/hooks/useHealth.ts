import { useState, useEffect, useCallback, useRef } from 'react';
import type { BackendConnectionState, HealthResponse } from '../types';
import { apiUrl, buildApiHeaders, setActiveDatasetId } from '../utils/api';

const NORMAL_POLL_MS = 15_000;
const WAKING_POLL_MS = 3_500;
const WAKE_GRACE_MS = 45_000;

function isLocalhostHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

export function useHealth() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<BackendConnectionState>('waking');
  const firstAttemptRef = useRef<number | null>(null);

  const fetchHealth = useCallback(async () => {
    if (firstAttemptRef.current === null) {
      firstAttemptRef.current = Date.now();
    }
    const local = isLocalhostHost();

    try {
      const res = await fetch(apiUrl('/health'), {
        headers: buildApiHeaders(),
      });

      const rawText = await res.text();
      let parsed: Partial<HealthResponse> | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as Partial<HealthResponse>) : null;
      } catch {
        parsed = null;
      }

      if (!res.ok) {
        const isProxyWarmup = !local && (res.status === 502 || res.status === 504) && !parsed?.error;
        const withinGrace = Date.now() - firstAttemptRef.current < WAKE_GRACE_MS;

        const detail =
          parsed?.error ||
          (res.status === 502 || res.status === 504
            ? local
              ? 'Backend unreachable on port 3000. Run "npm run server".'
              : `Gateway timeout (${res.status}).`
            : `HTTP ${res.status}${rawText ? `: ${rawText.slice(0, 140)}` : ''}`);

        setHealth(null);
        setHealthError(detail);
        setConnectionState(isProxyWarmup && withinGrace ? 'waking' : 'offline');
        return;
      }

      const data = parsed as HealthResponse;
      if (data?.dataset_id) {
        setActiveDatasetId(data.dataset_id);
      }
      setHealth(data);
      setHealthError(data?.error ?? null);
      setConnectionState(data?.status === 'healthy' ? 'online' : 'offline');
    } catch (err: unknown) {
      const withinGrace = Date.now() - (firstAttemptRef.current ?? Date.now()) < WAKE_GRACE_MS;
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to reach backend /health endpoint.';
      setHealth(null);
      setHealthError(local ? 'Backend unreachable on port 3000. Run "npm run server".' : msg);
      setConnectionState(!local && withinGrace ? 'waking' : 'offline');
    }
  }, []);

  useEffect(() => {
    const initialTimer = setTimeout(() => {
      void fetchHealth();
    }, 0);
    const interval = setInterval(
      () => {
        void fetchHealth();
      },
      connectionState === 'waking' ? WAKING_POLL_MS : NORMAL_POLL_MS,
    );
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [fetchHealth, connectionState]);

  return {
    health,
    healthError,
    isOnline: connectionState === 'online',
    connectionState,
    checkHealth: fetchHealth,
  };
}
