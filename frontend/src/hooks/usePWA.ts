'use client';

/**
 * usePWA
 *
 * Unified hook that:
 *  1. Registers and manages the service worker lifecycle
 *  2. Tracks online / offline connectivity
 *  3. Exposes Background Sync queue status
 *  4. Provides helpers to cache lab content via IndexedDB
 *
 * Closes #481
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { indexedDBManager, type CachedCourse, type QueuedTransaction } from '@/lib/storage/IndexedDBManager';
import { backgroundSyncService, type SyncEvent } from '@/lib/storage/BackgroundSyncService';

// ─── Types ────────────────────────────────────────────────────────────────────

export type PWAInstallStatus = 'idle' | 'installing' | 'installed' | 'updating' | 'ready' | 'error' | 'unsupported';

export interface PWAQueueSummary {
  pendingTransactions: number;
  pendingEnrollments: number;
}

export interface UsePWAReturn {
  /** Whether service workers are supported */
  isSupported: boolean;
  /** Current SW lifecycle status */
  swStatus: PWAInstallStatus;
  /** Whether the browser is online */
  isOnline: boolean;
  /** True if a new service worker is waiting to activate */
  updateAvailable: boolean;
  /** Queue counts */
  queue: PWAQueueSummary;
  /** Last sync event */
  lastSyncEvent: SyncEvent | null;
  /** Force skip-waiting to activate a pending update */
  applyUpdate: () => void;
  /** Queue a blockchain transaction for background sync */
  queueTransaction: (type: QueuedTransaction['type'], payload: Record<string, unknown>) => Promise<string>;
  /** Queue an enrollment for background sync */
  queueEnrollment: (courseId: string, studentId: string, payload: Record<string, unknown>) => Promise<string>;
  /** Cache a course's content for offline access */
  cacheCourse: (course: Omit<CachedCourse, 'cachedAt'>) => Promise<void>;
  /** Retrieve a cached course */
  getCachedCourse: (id: string) => Promise<CachedCourse | null>;
  /** Trigger immediate sync of pending queues */
  triggerSync: () => Promise<void>;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function usePWA(): UsePWAReturn {
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [swStatus, setSwStatus] = useState<PWAInstallStatus>('idle');
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [queue, setQueue] = useState<PWAQueueSummary>({
    pendingTransactions: 0,
    pendingEnrollments: 0,
  });
  const [lastSyncEvent, setLastSyncEvent] = useState<SyncEvent | null>(null);

  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);

  // ── Refresh queue counts ──────────────────────────────────────────────────

  const refreshQueue = useCallback(async () => {
    const summary = await backgroundSyncService.getQueueSummary();
    setQueue({
      pendingTransactions: summary.pendingTransactions,
      pendingEnrollments: summary.pendingEnrollments,
    });
  }, []);

  // ── Service worker registration ──────────────────────────────────────────

  const registerSW = useCallback(async () => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      setSwStatus('unsupported');
      return;
    }

    try {
      setSwStatus('installing');

      const registration = await navigator.serviceWorker.register('/sw.js', {
        scope: '/',
        updateViaCache: 'none',
      });

      registrationRef.current = registration;
      console.log('[usePWA] SW registered:', registration.scope);

      // Track lifecycle transitions
      registration.onupdatefound = () => {
        const newWorker = registration.installing;
        if (!newWorker) return;

        setSwStatus('installing');

        newWorker.onstatechange = () => {
          if (newWorker.state === 'installed') {
            if (navigator.serviceWorker.controller) {
              // A new SW is waiting — offer update to user
              setUpdateAvailable(true);
              setSwStatus('updating');
            } else {
              setSwStatus('installed');
            }
          }
          if (newWorker.state === 'activated') {
            setSwStatus('ready');
            setUpdateAvailable(false);
          }
        };
      };

      if (registration.active) setSwStatus('ready');

      // Periodic update check
      const updateInterval = setInterval(() => {
        registration.update().catch(() => {});
      }, 60_000);

      return () => clearInterval(updateInterval);
    } catch (error) {
      console.error('[usePWA] SW registration failed:', error);
      setSwStatus('error');
    }
  }, []);

  // ── Apply waiting SW update ──────────────────────────────────────────────

  const applyUpdate = useCallback(() => {
    const waiting = registrationRef.current?.waiting;
    if (!waiting) return;

    waiting.postMessage({ type: 'SKIP_WAITING' });

    let refreshing = false;
    navigator.serviceWorker.oncontrollerchange = () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    };
  }, []);

  // ── Network events ───────────────────────────────────────────────────────

  useEffect(() => {
    const handleOnline = async () => {
      setIsOnline(true);
      // Auto-trigger sync when connectivity is restored
      await backgroundSyncService.triggerSync();
      await refreshQueue();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [refreshQueue]);

  // ── SW message listener ──────────────────────────────────────────────────

  useEffect(() => {
    const unsubSW = backgroundSyncService.connectToServiceWorker();

    const unsubEvents = backgroundSyncService.on((event) => {
      setLastSyncEvent(event);
      // Refresh queue counts after any sync event
      refreshQueue();
    });

    return () => {
      unsubSW();
      unsubEvents();
    };
  }, [refreshQueue]);

  // ── Mount ────────────────────────────────────────────────────────────────

  useEffect(() => {
    let cleanupSW: (() => void) | undefined;

    const init = async () => {
      cleanupSW = await registerSW() ?? undefined;
      await refreshQueue();

      // Prune stale course cache on startup
      await indexedDBManager.pruneOldCourses();
    };

    init();

    return () => cleanupSW?.();
  }, [registerSW, refreshQueue]);

  // ── Exposed actions ──────────────────────────────────────────────────────

  const queueTransaction = useCallback(
    async (type: QueuedTransaction['type'], payload: Record<string, unknown>) => {
      const id = await backgroundSyncService.queueTransaction(type, payload);
      await refreshQueue();
      return id;
    },
    [refreshQueue]
  );

  const queueEnrollment = useCallback(
    async (courseId: string, studentId: string, payload: Record<string, unknown>) => {
      const id = await backgroundSyncService.queueEnrollment(courseId, studentId, payload);
      await refreshQueue();
      return id;
    },
    [refreshQueue]
  );

  const cacheCourse = useCallback(async (course: Omit<CachedCourse, 'cachedAt'>) => {
    await indexedDBManager.cacheCourse(course);
  }, []);

  const getCachedCourse = useCallback(async (id: string) => {
    return indexedDBManager.getCachedCourse(id);
  }, []);

  const triggerSync = useCallback(async () => {
    await backgroundSyncService.triggerSync();
    await refreshQueue();
  }, [refreshQueue]);

  return {
    isSupported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    swStatus,
    isOnline,
    updateAvailable,
    queue,
    lastSyncEvent,
    applyUpdate,
    queueTransaction,
    queueEnrollment,
    cacheCourse,
    getCachedCourse,
    triggerSync,
  };
}
