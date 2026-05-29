'use client';

/**
 * OfflineStatusBanner
 *
 * A sticky top banner that:
 *  - Appears when the user goes offline
 *  - Shows how many blockchain transactions / enrollments are queued
 *  - Offers a "Sync Now" button when back online
 *  - Notifies about available SW updates
 *
 * Closes #481
 */

import { useEffect, useState } from 'react';
import { usePWAContext } from '@/contexts/PWAContext';

export function OfflineStatusBanner() {
  const { isOnline, updateAvailable, queue, applyUpdate, triggerSync, swStatus } =
    usePWAContext();

  const [visible, setVisible] = useState(false);
  const [justCameOnline, setJustCameOnline] = useState(false);

  const hasPending = queue.pendingTransactions > 0 || queue.pendingEnrollments > 0;

  // Control banner visibility
  useEffect(() => {
    if (!isOnline) {
      setVisible(true);
      setJustCameOnline(false);
    } else if (justCameOnline) {
      // Show briefly when reconnecting with pending items
      const t = setTimeout(() => setJustCameOnline(false), 5000);
      return () => clearTimeout(t);
    } else if (!hasPending && !updateAvailable) {
      setVisible(false);
    }
  }, [isOnline, hasPending, updateAvailable, justCameOnline]);

  useEffect(() => {
    if (isOnline && hasPending) {
      setJustCameOnline(true);
      setVisible(true);
    }
  }, [isOnline, hasPending]);

  if (!visible && !updateAvailable) return null;

  return (
    <>
      {/* Update available banner */}
      {updateAvailable && (
        <div
          role="alert"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 9999,
            padding: '10px 20px',
            background: 'linear-gradient(90deg, #7c3aed, #a78bfa)',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '12px',
            fontSize: '14px',
            fontWeight: 500,
          }}
        >
          <span>🚀 A new version of Web3 Student Lab is available.</span>
          <button
            onClick={applyUpdate}
            style={{
              padding: '4px 14px',
              background: 'rgba(255,255,255,0.2)',
              border: '1px solid rgba(255,255,255,0.4)',
              borderRadius: '4px',
              color: '#fff',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            Update Now
          </button>
        </div>
      )}

      {/* Offline / sync banner */}
      {visible && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: updateAvailable ? '44px' : 0,
            left: 0,
            right: 0,
            zIndex: 9998,
            padding: '10px 20px',
            background: isOnline
              ? 'linear-gradient(90deg, #059669, #34d399)'
              : 'linear-gradient(90deg, #111827, #1f2937)',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '12px',
            fontSize: '14px',
            fontWeight: 500,
            borderBottom: isOnline ? 'none' : '1px solid #374151',
          }}
        >
          {isOnline ? (
            <>
              <span>✅ Back online.</span>
              {hasPending && (
                <>
                  <span style={{ color: 'rgba(255,255,255,0.8)' }}>
                    {queue.pendingTransactions + queue.pendingEnrollments} item(s) pending sync.
                  </span>
                  <button
                    onClick={triggerSync}
                    style={{
                      padding: '4px 14px',
                      background: 'rgba(255,255,255,0.2)',
                      border: '1px solid rgba(255,255,255,0.4)',
                      borderRadius: '4px',
                      color: '#fff',
                      cursor: 'pointer',
                      fontSize: '13px',
                    }}
                  >
                    Sync Now
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              <span>📡 You&apos;re offline.</span>
              <span style={{ color: 'rgba(255,255,255,0.7)' }}>
                Cached content is available. Actions will sync when you reconnect.
              </span>
              {hasPending && (
                <span
                  style={{
                    padding: '2px 10px',
                    background: 'rgba(124,58,237,0.5)',
                    borderRadius: '999px',
                    fontSize: '12px',
                  }}
                >
                  {queue.pendingTransactions + queue.pendingEnrollments} queued
                </span>
              )}
            </>
          )}

          {/* Dismiss button */}
          <button
            aria-label="Dismiss banner"
            onClick={() => setVisible(false)}
            style={{
              marginLeft: 'auto',
              background: 'none',
              border: 'none',
              color: 'rgba(255,255,255,0.7)',
              cursor: 'pointer',
              fontSize: '18px',
              lineHeight: 1,
              padding: 0,
            }}
          >
            ×
          </button>
        </div>
      )}
    </>
  );
}
