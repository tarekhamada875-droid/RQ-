/**
 * Garage feed listener + initial sync gate — the single Firestore listener on
 * garages/{id} for garage-owner sessions, the cache-first open gate, the
 * account-revoked detection, and the 10-second fallback timeout. Split from
 * the original useGarageSync.ts (F1, pure moves).
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { Garage } from '../../types';
import { garageService } from '../../services';
import { isLocalFirstEnabled, isPrepaidGarage } from '../../offline/flag';
import { applyLiveEventToGarage, connectGarageLiveRoom, type GarageLiveStatus } from '../../services/garageLiveService';

interface UseGarageFeedProps {
  isAuthReady: boolean;
  view: string;
  garage: Garage | null;
  setGarage: React.Dispatch<React.SetStateAction<Garage | null>>;
  // Audit F-4 (Phase 3b, 2026-11-26): for garage-owner sessions, the feed is
  // the single Firestore listener on garages/{id}. When it receives a fresh
  // (non-cached) snapshot where the doc no longer exists, it calls this
  // callback to trigger the same account-revoked toast + force-logout the
  // session guard used to perform on its own (now-removed) second onSnapshot.
  onAccountRevoked?: () => void;
}

export function useGarageFeed({
  isAuthReady,
  view,
  garage,
  setGarage,
  onAccountRevoked,
}: UseGarageFeedProps) {
  // ── Initial sync gate (cache-first, perf audit 2026-11-28) ──────────
  // The dashboard renders as soon as the garage listener delivers its
  // FIRST snapshot — cached OR fresh. IndexedDB persistence is enabled
  // (firebase.ts persistentLocalCache), so a cached snapshot represents
  // valid data from the user's own previous session on this device.
  // The fresh snapshot upgrades state in the background.
  //
  // History: the gate originally waited for a FRESH (non-cached) snapshot
  // to prevent stale cached data from clobbering optimistic UI writes
  // during the brief window between app open and first server snapshot.
  // That race no longer exists:
  //  1. The active-vehicles listener (with optimistic-vehicle merging) was
  //     retired (2026-11-23). The gate now waits on the garage
  //     listener alone.
  //  2. The _confirmedTransactionUntil merge rule (below) now
  //     protects confirmed counters from stale-snapshot overwrites for 2s
  //     after every transaction. Cached snapshots always merge (never
  //     full-overwrite), preserving confirmed fields indefinitely.
  //
  // The 10-second timeout remains as the fallback for when no cache exists
  // and the network is slow — so a flaky network cannot permanently lock
  // the user out. Only the garage view is gated — admin/delegate views use
  // different listeners and are not affected.
  //
  // RESUME PERF (stale-tab reopen audit 2026-11-17): the garage-view
  // listener now attaches as soon as the identity is known (restored
  // localStorage garage + auth ready) instead of after the server session
  // claim. On the owner's 9h-idle reopen that moved first-snapshot
  // delivery INTO the claim's own latency window (token refresh + validate)
  // instead of after it, so the gate is bounded by the claim alone. The
  // Firestore rules for garages/{id} are satisfied by the same
  // server-written garage_sessions doc the claim refreshes — still active
  // on a reopen (24h timeout). If the claim ultimately fails
  // (occupied/kicked/expired), the same logout flow that always handled it
  // fires, and this listener is torn down by the identity change; a
  // permission-denied listener is console noise, never rendered content.
  const [isInitialSyncComplete, setIsInitialSyncComplete] = useState(false);
  const garageFirstSnapshotReceivedRef = useRef(false);
  const initialSyncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const INITIAL_SYNC_TIMEOUT_MS = 10_000;

  // Tier 2 live room (owner-approved 2026-12): the fast path for dashboard
  // numbers between polls. The server pushes confirmed counters after every
  // check-in/check-out; a dropped socket reconnects with backoff while the
  // poll keeps anchoring truth. Status feeds the dashboard live pill.
  const [liveStatus, setLiveStatus] = useState<GarageLiveStatus>('connecting');

  // Audit F-4 (Phase 3b, 2026-11-26): re-entrance guard for account-revoked
  // eviction. Once the feed fires onAccountRevoked (fresh snapshot, doc gone),
  // subsequent snapshots must not re-trigger the toast/logout. Reset when the
  // subscription target changes (garageId/view) via the effect below.
  const accountRevokedRef = useRef(false);

  // Churn-loop fix (owner debug export rq-debug-2026-12-02-17-02-51.json):
  // onAccountRevoked used to be a dependency of the subscription effect. In
  // production its identity changes on every garage-state update
  // (handleAccountRevoked → handleLogout → the `garage` object in its
  // useCallback deps), and every snapshot delivers setGarage a new object —
  // so every snapshot re-ran the effect, every re-subscription delivered
  // another cached snapshot, and the cycle sustained itself at render speed:
  // the capture holds 600 register/unregister pairs of the SAME
  // garages/{id} listener inside 421 ms (~1,400 pairs/second) — the
  // wire-level signature behind the owner's "constant 100–150 KB/s
  // background drain" report. The callback is now read through a latest-ref
  // and the subscription is keyed only by its real target: auth readiness,
  // view, and the garage id. This sync effect must stay ABOVE the
  // subscription effect so the ref is current before any (re)subscription
  // reads it. Guarded by useGarageSync.listener-churn.test.tsx.
  const onAccountRevokedRef = useRef(onAccountRevoked);
  useEffect(() => {
    onAccountRevokedRef.current = onAccountRevoked;
  });

  // Ownership-change reset (F1 split): this is the feed half of the
  // coordinator's dataOwnerKey useLayoutEffect body — same mutations, same
  // order, moved verbatim so the coordinator can invoke it per cluster.
  const resetGate = useCallback(() => {
    // Reset initial-sync gate on owner/view/garage change. The new view needs
    // its own first-snapshot from its own listener before it can be
    // considered safe to interact with.
    garageFirstSnapshotReceivedRef.current = false;
    setIsInitialSyncComplete(false);
    if (initialSyncTimeoutRef.current) {
      clearTimeout(initialSyncTimeoutRef.current);
      initialSyncTimeoutRef.current = null;
    }
  }, []);

  // Current-garage document listener — early-attached (see the initial-sync
  // gate note above). Same callback contract as before; the only change is
  // that it no longer waits for the server session claim.
  useEffect(() => {
    if (!isAuthReady || view !== 'garage' || !garage?.id) {
      return;
    }

    // Audit F-4 (Phase 3b, 2026-11-26): reset the account-revoked guard for
    // each new subscription target. A fresh subscription to a different garage
    // (or the same garage after re-login) must be able to fire onAccountRevoked
    // again if that doc disappears.
    accountRevokedRef.current = false;

    let garageSubscriptionCurrent = true;
    const subscribedGarageId = garage?.id;
    const unsubCurrentGarage = subscribedGarageId
      ? garageService.subscribeToGarage(subscribedGarageId, (updatedGarage, metadata) => {
          // A callback already queued by the old listener must not replace the
          // active garage after a switch or logout.
          if (!garageSubscriptionCurrent || (updatedGarage && updatedGarage.id !== subscribedGarageId)) return;

          const fromCache = metadata?.fromCache ?? false;

          // Audit F-4 (Phase 3b, 2026-11-26): account-deletion detection.
          // The session guard used to detect this on a separate onSnapshot;
          // now the feed is the single listener for garage-owner sessions and
          // also handles this. Only act on FRESH (non-cached) non-existence —
          // cached non-existence can be stale (the doc exists on the server
          // but the local cache hasn't synced it). Mirrors the guard's original
          // fromCache rule. Once fired, the re-entrance guard prevents repeat
          // toasts/logout from subsequent snapshots during teardown.
          if (!updatedGarage) {
            if (!fromCache && !accountRevokedRef.current && onAccountRevokedRef.current) {
              accountRevokedRef.current = true;
              onAccountRevokedRef.current();
            }
            return;
          }

          // Cache-first gate (perf audit 2026-11-28): open the gate on the
          // FIRST snapshot — cached OR fresh. IndexedDB persistence is enabled,
          // so a cached snapshot is valid data from the user's own previous
          // session. The fresh snapshot upgrades state in the background. The
          // _confirmedTransactionUntil merge rule below protects confirmed
          // counters from stale-snapshot overwrites during transactions.
          if (!garageFirstSnapshotReceivedRef.current) {
            garageFirstSnapshotReceivedRef.current = true;
            setIsInitialSyncComplete(true);
            if (initialSyncTimeoutRef.current) {
              clearTimeout(initialSyncTimeoutRef.current);
              initialSyncTimeoutRef.current = null;
            }
          }

          // Stale-snapshot guard. After a confirmed transaction, the Worker
          // response set `_confirmedTransactionUntil` on the garage state.
          // During that 2-second window, a stale Firestore snapshot can arrive
          // and overwrite the just-confirmed fields, causing the "flip then
          // revert then settle" flicker.
          //
          // CACHED-snapshot rule: if `fromCache === true`, the snapshot is
          // from the local cache and may be stale (queued before the user's
          // write committed, or cached from a prior session). In that case we
          // ALWAYS merge (preserve confirmed fields) regardless of the 2s
          // guard — cached snapshots are never authoritative.
          setGarage((current) => {
            if (!current) return updatedGarage;
            const guardUntil = (current as any)._confirmedTransactionUntil;
            const guardActive = guardUntil && Date.now() <= guardUntil;
            if (!guardActive && !fromCache) {
              return updatedGarage; // fresh snapshot, no active guard → full overwrite
            }
            // Either (a) guard active, or (b) cached snapshot — preserve
            // confirmed counters. For cached snapshots, also preserve the
            // daily-rolling stats (todayCount, todayRevenue, etc.) since those
            // are exactly the fields that visibly flicker when a stale cached
            // snapshot overwrites a just-confirmed transaction.
            const preserved: Partial<Garage> = {
              credits: current.credits,
              carsInside: current.carsInside,
            };
            if (fromCache) {
              (preserved as any).todayCount = current.todayCount;
              (preserved as any).todayRevenue = current.todayRevenue;
              (preserved as any).totalRevenue = current.totalRevenue;
              (preserved as any).totalVehiclesOut = current.totalVehiclesOut;
              (preserved as any).lastTransactionDate = current.lastTransactionDate;
              // Preserve the badge-trigger timestamp too — a stale cached
              // snapshot may carry an older lastCreditGrantAt (queued before
              // the fresh write committed). Letting it overwrite would
              // briefly suppress the "new credit grant" badge that the
              // fresh snapshot just turned on, causing a visible flicker.
              // See useCreditGrantNotification + audit Option 2 (2026-11-08).
              (preserved as any).lastCreditGrantAt = current.lastCreditGrantAt;
            }
            return {
              ...updatedGarage,
              ...preserved,
              _confirmedTransactionUntil: guardUntil, // keep the guard alive if it was active
            } as Garage;
          });
        })
      : () => {};

    // Local-first offline reopen: the garage identity was restored from
    // localStorage and the notebook is the truth for everything the
    // dashboard does — waiting 10s for a network snapshot that cannot
    // arrive only delays the inevitable. Open the gate immediately; the
    // poll opens it normally when the connection returns.
    if (
      !garageFirstSnapshotReceivedRef.current &&
      typeof navigator !== 'undefined' &&
      !navigator.onLine &&
      isLocalFirstEnabled() &&
      isPrepaidGarage(garage)
    ) {
      garageFirstSnapshotReceivedRef.current = true;
      setIsInitialSyncComplete(true);
    }

    // 10-second safety timeout: if Firestore cannot deliver a fresh snapshot
    // (e.g. flaky network at reopen), unlock the dashboard anyway so the user
    // is not permanently blocked from working. (Moved here from the retired
    // active-vehicles listener, 2026-11-23.)
    if (!initialSyncTimeoutRef.current) {
      initialSyncTimeoutRef.current = setTimeout(() => {
        setIsInitialSyncComplete(true);
        initialSyncTimeoutRef.current = null;
      }, INITIAL_SYNC_TIMEOUT_MS);
    }

    return () => {
      garageSubscriptionCurrent = false;
      unsubCurrentGarage();
    };
  }, [isAuthReady, view, garage?.id, setGarage]);

  // Live-room subscription — same identity contract as the poll feed above.
  // Events carry server-confirmed counters, so they apply directly onto the
  // current state (applyLiveEventToGarage is a no-op on identity mismatch).
  useEffect(() => {
    if (!isAuthReady || view !== 'garage' || !garage?.id) {
      setLiveStatus('connecting');
      return;
    }
    const liveGarageId = garage.id;
    let liveSubscriptionCurrent = true;
    const disconnectLive = connectGarageLiveRoom({
      garageId: liveGarageId,
      onEvent: (event) => {
        if (!liveSubscriptionCurrent) return;
        setGarage((current) => applyLiveEventToGarage(current, event));
      },
      onStatus: (status) => {
        if (liveSubscriptionCurrent) setLiveStatus(status);
      }
    });
    return () => {
      liveSubscriptionCurrent = false;
      disconnectLive();
      setLiveStatus('connecting');
    };
  }, [isAuthReady, view, garage?.id, setGarage]);

  return {
    isInitialSyncComplete,
    resetGate,
    liveStatus,
  };
}
