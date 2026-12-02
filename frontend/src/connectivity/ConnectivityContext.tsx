import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import type { ReactNode } from 'react';
import { subscribeNetwork } from '../lib/api';

/**
 * Watches the link to the main server. Terminals keep the UI alive while the
 * server is off (power cut, reboot), retry quickly, and confirm recovery as
 * soon as the server answers again — no manual reload required to see state.
 */

export type ConnectionStatus = 'checking' | 'online' | 'offline';

interface ConnectivityState {
  status: ConnectionStatus;
  /** Epoch ms of the last successful probe. */
  lastOkAt: number | null;
  /** Number of consecutive failed probes since the link was last up. */
  failures: number;
  latencyMs: number | null;
  /** True for a few seconds after the link comes back. */
  justReconnected: boolean;
  retryNow: () => void;
}

const ConnectivityContext = createContext<ConnectivityState | null>(null);

const PROBE_TIMEOUT_MS = 3500;
const ONLINE_INTERVAL_MS = 8000;
const OFFLINE_FAST_MS = 1500;
const OFFLINE_SLOW_MS = 4000;
const FAST_RETRIES = 6;

export function ConnectivityProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConnectionStatus>('checking');
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [failures, setFailures] = useState(0);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [justReconnected, setJustReconnected] = useState(false);

  const statusRef = useRef<ConnectionStatus>('checking');
  const timerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const failuresRef = useRef(0);
  const mountedRef = useRef(true);
  const lastOkRef = useRef<number | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const probe = useCallback(async () => {
    if (inFlightRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      statusRef.current = 'offline';
      setStatus('offline');
      setFailures(1);
      failuresRef.current = 1;
      return;
    }
    inFlightRef.current = true;
    const started = performance.now();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch('/api/health/live', {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!mountedRef.current) return;
      const elapsed = Math.round(performance.now() - started);
      const wasOffline = statusRef.current === 'offline';
      const now = Date.now();
      statusRef.current = 'online';
      failuresRef.current = 0;
      lastOkRef.current = now;
      setStatus('online');
      setLastOkAt(now);
      setLatencyMs(elapsed);
      setFailures(0);
      if (wasOffline) {
        setJustReconnected(true);
        window.setTimeout(() => setJustReconnected(false), 4000);
      }
    } catch {
      if (!mountedRef.current) return;
      statusRef.current = 'offline';
      failuresRef.current += 1;
      setStatus('offline');
      setFailures(failuresRef.current);
      setLatencyMs(null);
    } finally {
      window.clearTimeout(timeout);
      inFlightRef.current = false;
    }
  }, []);

  // Schedule the next probe at a cadence that matches the current state.
  const scheduleNext = useCallback(() => {
    clearTimer();
    const offline = statusRef.current !== 'online';
    const delay = offline
      ? failuresRef.current <= FAST_RETRIES
        ? OFFLINE_FAST_MS
        : OFFLINE_SLOW_MS
      : ONLINE_INTERVAL_MS;
    timerRef.current = window.setTimeout(async () => {
      await probe();
      scheduleNext();
    }, delay);
  }, [probe]);

  useEffect(() => {
    mountedRef.current = true;
    void probe().then(scheduleNext);

    const onOnline = () => {
      void probe().then(scheduleNext);
    };
    const onOffline = () => {
      statusRef.current = 'offline';
      setStatus('offline');
      failuresRef.current += 1;
      setFailures(failuresRef.current);
      scheduleNext();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void probe();
    };
    const unsubscribe = subscribeNetwork((reachable) => {
      if (reachable) {
        if (statusRef.current !== 'online') {
          void probe().then(scheduleNext);
        } else if (Date.now() - (lastOkRef.current ?? 0) > 30_000) {
          const now = Date.now();
          lastOkRef.current = now;
          setLastOkAt(now);
        }
      } else if (statusRef.current === 'online') {
        statusRef.current = 'offline';
        setStatus('offline');
        failuresRef.current += 1;
        setFailures(failuresRef.current);
        void probe().then(scheduleNext);
      }
    });

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      mountedRef.current = false;
      clearTimer();
      unsubscribe();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [probe, scheduleNext]);

  const retryNow = useCallback(() => {
    void probe().then(scheduleNext);
  }, [probe, scheduleNext]);

  const value = useMemo<ConnectivityState>(
    () => ({ status, lastOkAt, failures, latencyMs, justReconnected, retryNow }),
    [status, lastOkAt, failures, latencyMs, justReconnected, retryNow],
  );

  return (
    <ConnectivityContext.Provider value={value}>{children}</ConnectivityContext.Provider>
  );
}

export function useConnectivity(): ConnectivityState {
  const ctx = useContext(ConnectivityContext);
  if (!ctx) throw new Error('useConnectivity must be used inside ConnectivityProvider');
  return ctx;
}
