'use client';

/**
 * IndexedDBManager
 *
 * Central IndexedDB layer for offline-first state persistence.
 * Stores:
 *  - courseCache   – offline copies of lab / course content
 *  - txQueue       – queued blockchain transactions awaiting Background Sync
 *  - enrollmentQueue – queued enrollment requests
 *  - userState     – user preferences, progress snapshots, wallet state
 *
 * Closes #481
 */

// ─── Schema ───────────────────────────────────────────────────────────────────

export interface CachedCourse {
  id: string;
  title: string;
  description?: string;
  content?: unknown;
  modules?: unknown[];
  updatedAt: number;
  cachedAt: number;
}

export interface QueuedTransaction {
  id: string;
  type: 'enroll' | 'certificate' | 'payment' | 'custom';
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  retries: number;
  createdAt: number;
  completedAt?: number;
  result?: unknown;
  error?: string;
}

export interface QueuedEnrollment {
  id: string;
  courseId: string;
  studentId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  createdAt: number;
  completedAt?: number;
  result?: unknown;
  error?: string;
}

export interface UserStateRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

// ─── Store names (kept in sync with sw.js) ────────────────────────────────────
const DB_NAME = 'w3sl-offline-db';
const DB_VERSION = 3;

const STORES = {
  TX_QUEUE: 'txQueue',
  ENROLLMENT_QUEUE: 'enrollmentQueue',
  COURSE_CACHE: 'courseCache',
  USER_STATE: 'userState',
} as const;

type StoreName = (typeof STORES)[keyof typeof STORES];

// ─── Core manager ─────────────────────────────────────────────────────────────

export class IndexedDBManager {
  private dbPromise: Promise<IDBDatabase> | null = null;

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;

        // txQueue
        if (!db.objectStoreNames.contains(STORES.TX_QUEUE)) {
          const txStore = db.createObjectStore(STORES.TX_QUEUE, { keyPath: 'id' });
          txStore.createIndex('status', 'status', { unique: false });
          txStore.createIndex('createdAt', 'createdAt', { unique: false });
        }

        // enrollmentQueue
        if (!db.objectStoreNames.contains(STORES.ENROLLMENT_QUEUE)) {
          const enrollStore = db.createObjectStore(STORES.ENROLLMENT_QUEUE, { keyPath: 'id' });
          enrollStore.createIndex('status', 'status', { unique: false });
        }

        // courseCache
        if (!db.objectStoreNames.contains(STORES.COURSE_CACHE)) {
          const courseStore = db.createObjectStore(STORES.COURSE_CACHE, { keyPath: 'id' });
          courseStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }

        // userState
        if (!db.objectStoreNames.contains(STORES.USER_STATE)) {
          db.createObjectStore(STORES.USER_STATE, { keyPath: 'key' });
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
    });

    return this.dbPromise;
  }

  // ── Generic helpers ─────────────────────────────────────────────────────────

  private async tx<T>(
    store: StoreName,
    mode: IDBTransactionMode,
    op: (objectStore: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const objectStore = transaction.objectStore(store);
      const request = op(objectStore);
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error ?? new Error('IDB operation failed'));
    });
  }

  private async txAll<T>(
    store: StoreName,
    mode: IDBTransactionMode,
    op: (objectStore: IDBObjectStore) => IDBRequest<T[]>
  ): Promise<T[]> {
    return this.tx<T[]>(store, mode, op as (s: IDBObjectStore) => IDBRequest<T[]>);
  }

  // ── Course cache ────────────────────────────────────────────────────────────

  async cacheCourse(course: Omit<CachedCourse, 'cachedAt'>): Promise<void> {
    await this.tx(STORES.COURSE_CACHE, 'readwrite', (store) =>
      store.put({ ...course, cachedAt: Date.now() } as CachedCourse)
    );
  }

  async getCachedCourse(id: string): Promise<CachedCourse | null> {
    const result = await this.tx<CachedCourse | undefined>(
      STORES.COURSE_CACHE,
      'readonly',
      (store) => store.get(id)
    );
    return result ?? null;
  }

  async getAllCachedCourses(): Promise<CachedCourse[]> {
    return this.txAll<CachedCourse>(STORES.COURSE_CACHE, 'readonly', (store) => store.getAll());
  }

  async deleteCachedCourse(id: string): Promise<void> {
    await this.tx(STORES.COURSE_CACHE, 'readwrite', (store) => store.delete(id));
  }

  /** Remove cached courses older than `maxAgeMs` milliseconds. */
  async pruneOldCourses(maxAgeMs = 7 * 24 * 60 * 60 * 1000): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    const all = await this.getAllCachedCourses();
    await Promise.all(
      all.filter((c) => c.cachedAt < cutoff).map((c) => this.deleteCachedCourse(c.id))
    );
  }

  // ── Transaction queue ────────────────────────────────────────────────────────

  async enqueueTransaction(
    tx: Omit<QueuedTransaction, 'status' | 'retries' | 'createdAt'>
  ): Promise<void> {
    const record: QueuedTransaction = {
      ...tx,
      status: 'pending',
      retries: 0,
      createdAt: Date.now(),
    };
    await this.tx(STORES.TX_QUEUE, 'readwrite', (store) => store.put(record));
  }

  async getQueuedTransactions(
    status?: QueuedTransaction['status']
  ): Promise<QueuedTransaction[]> {
    const db = await this.open();
    return new Promise<QueuedTransaction[]>((resolve, reject) => {
      const transaction = db.transaction(STORES.TX_QUEUE, 'readonly');
      const store = transaction.objectStore(STORES.TX_QUEUE);
      const request = status ? store.index('status').getAll(status) : store.getAll();
      request.onsuccess = () => resolve((request.result as QueuedTransaction[]) ?? []);
      request.onerror = () => reject(request.error);
    });
  }

  async updateTransaction(
    id: string,
    updates: Partial<QueuedTransaction>
  ): Promise<void> {
    const existing = await this.tx<QueuedTransaction | undefined>(
      STORES.TX_QUEUE,
      'readonly',
      (store) => store.get(id)
    );
    if (!existing) return;
    await this.tx(STORES.TX_QUEUE, 'readwrite', (store) =>
      store.put({ ...existing, ...updates })
    );
  }

  async deleteTransaction(id: string): Promise<void> {
    await this.tx(STORES.TX_QUEUE, 'readwrite', (store) => store.delete(id));
  }

  async clearCompletedTransactions(): Promise<void> {
    const completed = await this.getQueuedTransactions('completed');
    await Promise.all(completed.map((tx) => this.deleteTransaction(tx.id)));
  }

  // ── Enrollment queue ─────────────────────────────────────────────────────────

  async enqueueEnrollment(
    enrollment: Omit<QueuedEnrollment, 'status' | 'createdAt'>
  ): Promise<void> {
    const record: QueuedEnrollment = {
      ...enrollment,
      status: 'pending',
      createdAt: Date.now(),
    };
    await this.tx(STORES.ENROLLMENT_QUEUE, 'readwrite', (store) => store.put(record));
  }

  async getQueuedEnrollments(
    status?: QueuedEnrollment['status']
  ): Promise<QueuedEnrollment[]> {
    const db = await this.open();
    return new Promise<QueuedEnrollment[]>((resolve, reject) => {
      const transaction = db.transaction(STORES.ENROLLMENT_QUEUE, 'readonly');
      const store = transaction.objectStore(STORES.ENROLLMENT_QUEUE);
      const request = status ? store.index('status').getAll(status) : store.getAll();
      request.onsuccess = () => resolve((request.result as QueuedEnrollment[]) ?? []);
      request.onerror = () => reject(request.error);
    });
  }

  async updateEnrollment(
    id: string,
    updates: Partial<QueuedEnrollment>
  ): Promise<void> {
    const existing = await this.tx<QueuedEnrollment | undefined>(
      STORES.ENROLLMENT_QUEUE,
      'readonly',
      (store) => store.get(id)
    );
    if (!existing) return;
    await this.tx(STORES.ENROLLMENT_QUEUE, 'readwrite', (store) =>
      store.put({ ...existing, ...updates })
    );
  }

  // ── User state ───────────────────────────────────────────────────────────────

  async setUserState(key: string, value: unknown): Promise<void> {
    const record: UserStateRecord = { key, value, updatedAt: Date.now() };
    await this.tx(STORES.USER_STATE, 'readwrite', (store) => store.put(record));
  }

  async getUserState<T = unknown>(key: string): Promise<T | null> {
    const result = await this.tx<UserStateRecord | undefined>(
      STORES.USER_STATE,
      'readonly',
      (store) => store.get(key)
    );
    return result ? (result.value as T) : null;
  }

  async deleteUserState(key: string): Promise<void> {
    await this.tx(STORES.USER_STATE, 'readwrite', (store) => store.delete(key));
  }

  async getAllUserState(): Promise<UserStateRecord[]> {
    return this.txAll<UserStateRecord>(STORES.USER_STATE, 'readonly', (store) =>
      store.getAll()
    );
  }

  // ── Diagnostics ──────────────────────────────────────────────────────────────

  async getStoreSummary(): Promise<{
    txQueue: number;
    enrollmentQueue: number;
    courseCache: number;
    userState: number;
  }> {
    const [txQueue, enrollmentQueue, courseCache, userState] = await Promise.all([
      this.getQueuedTransactions(),
      this.getQueuedEnrollments(),
      this.getAllCachedCourses(),
      this.getAllUserState(),
    ]);
    return {
      txQueue: txQueue.length,
      enrollmentQueue: enrollmentQueue.length,
      courseCache: courseCache.length,
      userState: userState.length,
    };
  }
}

// Singleton export
export const indexedDBManager = new IndexedDBManager();
