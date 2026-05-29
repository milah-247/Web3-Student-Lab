'use client';

/**
 * PWAProvider
 *
 * React context that exposes the full PWA state (online status, SW lifecycle,
 * sync queue counts, update availability) to the entire component tree.
 * Wraps the root layout so every page can consume usePWAContext().
 *
 * Closes #481
 */

import { createContext, useContext, type ReactNode } from 'react';
import { usePWA, type UsePWAReturn } from '@/hooks/usePWA';

// ─── Context ──────────────────────────────────────────────────────────────────

const PWAContext = createContext<UsePWAReturn | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function PWAProvider({ children }: { children: ReactNode }) {
  const pwa = usePWA();
  return <PWAContext.Provider value={pwa}>{children}</PWAContext.Provider>;
}

// ─── Consumer hook ────────────────────────────────────────────────────────────

export function usePWAContext(): UsePWAReturn {
  const ctx = useContext(PWAContext);
  if (!ctx) {
    throw new Error('usePWAContext must be used within a <PWAProvider>');
  }
  return ctx;
}
