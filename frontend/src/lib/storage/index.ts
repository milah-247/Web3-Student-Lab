/**
 * Storage module barrel
 * Closes #481
 */
export { DatabaseManager } from './DatabaseManager';
export type { StoredFileRecord, StoredMetadataRecord } from './DatabaseManager';

export { SyncManager } from './SyncManager';

export { IndexedDBManager, indexedDBManager } from './IndexedDBManager';
export type {
  CachedCourse,
  QueuedTransaction,
  QueuedEnrollment,
  UserStateRecord,
} from './IndexedDBManager';

export { BackgroundSyncService, backgroundSyncService } from './BackgroundSyncService';
export type { SyncEvent } from './BackgroundSyncService';
export { BLOCKCHAIN_SYNC_TAG, ENROLLMENT_SYNC_TAG } from './BackgroundSyncService';
