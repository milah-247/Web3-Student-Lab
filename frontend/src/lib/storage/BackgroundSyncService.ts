'use client';

/**
 * BackgroundSyncService
 *
 * Wraps the browser's Background Sync API (SyncManager) to queue
 * blockchain transactions and enrollment requests for deferred processing
 * when the user is offline. Falls back to in-memory retry polling
 * when the API is unavailable (e.g. desktop Chrome without HTTPS).
 *
 * Closes #481
 */

import { nanoid } from 'nanoid';
import { indexedDBManager, type QueuedTransaction, type QueuedEnrollment } from './IndexedDBManager';

// Sync tags – must match the constants in public/sw.js
export const BLOCKCHAIN_SYNC_TAG = 'blockchain-tx-sync';
export const ENROLLMENT_SYNC_TAG = 'enrollment-sync';

type SyncEventListener = (event: SyncEvent) => void;

export interface SyncEvent {
  type:
    | 'TX_QUEUED'
    | 'TX_SYNC_SUCCESS'
    | 'TX_SYNC_FAILED'
    | 'ENROLLMENT_QUEUED'
    | 'ENROLLMENT_SYNC_SUCCESS'
    | 'ENROLLMENT_SYNC_FAILED'
    | 'SYNC_TRIGGERED';
  id: string;
  data?: unknown;
  error?: string;
}

export class BackgroundSyncService {
  private listeners = new Set<SyncEventListener>();
  private pollingTimer: ReturnType<typeof setInterval> | null = null;

  // ── Listener management ─────────────────────────────────────────────────────

  on(listener: SyncEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: SyncEvent) {
    this.listeners.forEach((l) => l(event));
  }

  // ── Background Sync registration ────────────────────────────────────────────

  private async requestSync(tag: string): Promise<void> {
    if (typeof window === 'undefined') return;
    try {
      const registration = await navigator.serviceWorker?.ready;
      // The SyncManager API is in navigator.serviceWorker.registration
      if ((registration as any)?.sync) {
        await (registration as any).sync.register(tag);
        console.log(`[BGSync] Registered sync tag: ${tag}`);
      } else {
        // Fallback: poll manually
        this.startPolling();
      }
    } catch {
      // Silently fall back to polling
      this.startPolling();
    }
  }

  // ── Blockchain transactions ──────────────────────────────────────────────────

  /**
   * Queue a blockchain transaction for deferred processing.
   * Automatically triggers Background Sync when online.
   */
  async queueTransaction(
    type: QueuedTransaction['type'],
    payload: Record<string, unknown>
  ): Promise<string> {
    const id = nanoid();
    await indexedDBManager.enqueueTransaction({ id, type, payload });
    await this.requestSync(BLOCKCHAIN_SYNC_TAG);
    this.emit({ type: 'TX_QUEUED', id, data: { type, payload } });
    console.log(`[BGSync] Transaction queued: ${id} (${type})`);
    return id;
  }

  /** Process pending blockchain transactions in-process (fallback). */
  async processTransactionQueue(): Promise<void> {
    const pending = await indexedDBManager.getQueuedTransactions('pending');
    for (const tx of pending) {
      await this.syncTransaction(tx);
    }
  }

  private async syncTransaction(tx: QueuedTransaction): Promise<void> {
    try {
      await indexedDBManager.updateTransaction(tx.id, { status: 'processing' });

      const response = await fetch('/api/blockchain/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tx.payload),
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const result = await response.json();
      await indexedDBManager.updateTransaction(tx.id, {
        status: 'completed',
        result,
        completedAt: Date.now(),
      });

      this.emit({ type: 'TX_SYNC_SUCCESS', id: tx.id, data: result });
    } catch (error) {
      const retries = (tx.retries || 0) + 1;
      if (retries >= 5) {
        await indexedDBManager.updateTransaction(tx.id, {
          status: 'failed',
          retries,
          error: String(error),
        });
        this.emit({ type: 'TX_SYNC_FAILED', id: tx.id, error: String(error) });
      } else {
        await indexedDBManager.updateTransaction(tx.id, { status: 'pending', retries });
      }
    }
  }

  // ── Enrollment requests ──────────────────────────────────────────────────────

  /**
   * Queue an enrollment request for deferred submission when offline.
   */
  async queueEnrollment(
    courseId: string,
    studentId: string,
    payload: Record<string, unknown>
  ): Promise<string> {
    const id = nanoid();
    await indexedDBManager.enqueueEnrollment({ id, courseId, studentId, payload });
    await this.requestSync(ENROLLMENT_SYNC_TAG);
    this.emit({ type: 'ENROLLMENT_QUEUED', id, data: { courseId, studentId } });
    console.log(`[BGSync] Enrollment queued: ${id}`);
    return id;
  }

  /** Process pending enrollment requests in-process (fallback). */
  async processEnrollmentQueue(): Promise<void> {
    const pending = await indexedDBManager.getQueuedEnrollments('pending');
    for (const enrollment of pending) {
      await this.syncEnrollment(enrollment);
    }
  }

  private async syncEnrollment(enrollment: QueuedEnrollment): Promise<void> {
    try {
      await indexedDBManager.updateEnrollment(enrollment.id, { status: 'processing' });

      const response = await fetch('/api/enrollments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(enrollment.payload),
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const result = await response.json();
      await indexedDBManager.updateEnrollment(enrollment.id, {
        status: 'completed',
        result,
        completedAt: Date.now(),
      });

      this.emit({ type: 'ENROLLMENT_SYNC_SUCCESS', id: enrollment.id, data: result });
    } catch (error) {
      await indexedDBManager.updateEnrollment(enrollment.id, {
        status: 'failed',
        error: String(error),
      });
      this.emit({ type: 'ENROLLMENT_SYNC_FAILED', id: enrollment.id, error: String(error) });
    }
  }

  // ── Manual trigger ───────────────────────────────────────────────────────────

  /**
   * Manually trigger sync of all queues (e.g. when coming back online).
   */
  async triggerSync(): Promise<void> {
    if (!navigator.onLine) return;

    this.emit({ type: 'SYNC_TRIGGERED', id: 'manual' });

    // Tell service worker to sync
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'TRIGGER_SYNC' });
    } else {
      // Direct in-process sync as fallback
      await Promise.all([
        this.processTransactionQueue(),
        this.processEnrollmentQueue(),
      ]);
    }
  }

  // ── Polling fallback ─────────────────────────────────────────────────────────

  /** Start polling for pending items (used when Background Sync API is not available). */
  startPolling(intervalMs = 30_000): void {
    if (this.pollingTimer) return;
    this.pollingTimer = setInterval(async () => {
      if (navigator.onLine) {
        await this.triggerSync();
      }
    }, intervalMs);
    console.log('[BGSync] Fallback polling started.');
  }

  stopPolling(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  // ── Service worker message bridge ────────────────────────────────────────────

  /**
   * Wire up SW message events so that sync results are forwarded to
   * registered listeners. Call this once on app startup.
   */
  connectToServiceWorker(): () => void {
    if (typeof window === 'undefined' || !navigator.serviceWorker) return () => {};

    const handler = (event: MessageEvent) => {
      const { type, txId, enrollmentId, result, error } = event.data || {};

      if (type === 'TX_SYNC_SUCCESS') {
        this.emit({ type: 'TX_SYNC_SUCCESS', id: txId, data: result });
      } else if (type === 'TX_SYNC_FAILED') {
        this.emit({ type: 'TX_SYNC_FAILED', id: txId, error });
      } else if (type === 'ENROLLMENT_SYNC_SUCCESS') {
        this.emit({ type: 'ENROLLMENT_SYNC_SUCCESS', id: enrollmentId, data: result });
      } else if (type === 'ENROLLMENT_SYNC_FAILED') {
        this.emit({ type: 'ENROLLMENT_SYNC_FAILED', id: enrollmentId, error });
      }
    };

    navigator.serviceWorker.addEventListener('message', handler);
    return () => navigator.serviceWorker.removeEventListener('message', handler);
  }

  // ── Diagnostics ──────────────────────────────────────────────────────────────

  async getQueueSummary() {
    const [pending, pendingEnroll] = await Promise.all([
      indexedDBManager.getQueuedTransactions('pending'),
      indexedDBManager.getQueuedEnrollments('pending'),
    ]);
    return {
      pendingTransactions: pending.length,
      pendingEnrollments: pendingEnroll.length,
      isSyncAPIAvailable: typeof window !== 'undefined' && 'SyncManager' in window,
      isOnline: typeof navigator !== 'undefined' && navigator.onLine,
    };
  }
}

// Singleton export
export const backgroundSyncService = new BackgroundSyncService();
