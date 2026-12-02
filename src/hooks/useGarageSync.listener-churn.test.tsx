/**
 * Listener-churn regression — owner debug export 2026-12-02
 * (rq-debug-2026-12-02-17-02-51.json).
 *
 * The export captured 600 register/unregister pairs of the SAME
 * garages/{id} listener inside 421 ms (~1,400 pairs/second) while the
 * garage dashboard sat idle — the wire-level signature behind the
 * "constant 100–150 KB/s background drain" report.
 *
 * The loop (production wiring, useGarageApp.ts + useGarageSession/
 * useLogoutFlow.ts + useGarageSync/garageFeed.ts):
 *   1. the feed effect subscribes to garages/{id};
 *   2. Firestore (persistentLocalCache) delivers the first snapshot of
 *      every fresh subscription almost immediately, from cache;
 *   3. the snapshot callback calls setGarage with a NEW object — both
 *      branches return a fresh object, so every snapshot re-renders;
 *   4. handleLogout (useLogoutFlow) lists `garage` in its useCallback
 *      deps → new identity on every snapshot;
 *   5. handleAccountRevoked depends on handleLogout → new identity;
 *   6. the feed effect lists onAccountRevoked in its deps → cleanup +
 *      re-subscribe → goto 2. The loop self-sustains at render speed.
 *
 * The test harness mirrors that exact chain: real useState-backed
 * setGarage, a handleLogout-shaped useCallback over `garage`, and a
 * subscribe mock that delivers a cached snapshot per attach (what the
 * Firestore SDK does with persistentLocalCache). Healthy behavior is
 * ONE attach for a stable subscription target; the churn storm is
 * hundreds.
 */
import { act, cleanup, render } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGarageSync } from './useGarageSync';

const serviceMocks = vi.hoisted(() => ({
  subscribeToGarage: vi.fn(),
  getGarageById: vi.fn(async () => null),
  getDashboardData: vi.fn(),
  getDashboardDataPage: vi.fn(),
  getAdminGaragesPage: vi.fn(async () => ({ garages: [], lastDoc: null, hasMore: false })),
  getAdminDelegatesPage: vi.fn(async () => ({ delegates: [], lastDoc: null, hasMore: false }))
}));

vi.mock('../services', () => ({
  garageService: serviceMocks,
  garageDeletionService: serviceMocks,
  vehicleService: serviceMocks,
  delegateService: serviceMocks,
  adminService: serviceMocks,
  authService: serviceMocks,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const CURRENT_DOC = { id: 'garage-a', name: 'My Garage', credits: 19, carsInside: 1 };

/**
 * The Firestore contract the real persistentLocalCache gives us: every
 * attach delivers the current view of the doc as an immediate cached
 * snapshot (a NEW object each time — the real service wraps snapshots as
 * `callback({ id: snapshot.id, ...snapshot.data() })`).
 */
function installCachedSnapshotDelivery() {
  serviceMocks.subscribeToGarage.mockImplementation(
    (_garageId: string, callback: (garage: any, metadata?: { fromCache: boolean; hasPendingWrites: boolean }) => void) => {
      const timer = setTimeout(
        () => callback({ ...CURRENT_DOC }, { fromCache: true, hasPendingWrites: false }),
        0
      );
      return () => clearTimeout(timer);
    }
  );
}

/**
 * Harness A — mirrors the REAL production chain. Do not "fix" the
 * unstable callback here: its instability is the production bug under
 * test, replicated verbatim from useLogoutFlow.ts (handleLogout deps
 * include the `garage` object) and useGarageApp.ts (the feed receives
 * session.handleAccountRevoked directly).
 */
function ProductionWiringHarness() {
  // Production restores the garage from localStorage (useLocalStorageState
  // 'app_garage') before the dashboard mounts — the feed attaches while the
  // doc is present. Start with it loaded, same as the real open-garage state.
  const [garage, setGarage] = useState<any>(() => ({ ...CURRENT_DOC }));
  // MIRROR of useLogoutFlow.ts: handleLogout = useCallback(..., [view,
  // garage, delegate, sessionId, setGarage, setDelegate, setView]) — the
  // identity-changing member in the loop is `garage`; the rest are
  // stable in production (string/booleans/raw useState setters).
  const handleLogout = useCallback(() => {}, [garage]);
  // MIRROR of useLogoutFlow.ts: handleAccountRevoked = useCallback(...,
  // [showToast, handleLogout]) — showToast is stable in production, so
  // handleLogout drives the identity.
  const handleAccountRevoked = useCallback(() => {}, [handleLogout]);
  useGarageSync({
    isSessionReady: true,
    isAuthReady: true,
    user: { uid: 'user-1' },
    view: 'garage',
    garage,
    setGarage,
    delegate: null,
    setDelegate: () => {},
    selectedGarageForDetails: null,
    setSelectedGarageForDetails: () => {},
    onAccountRevoked: handleAccountRevoked,
  });
  return null;
}

/**
 * Harness B — everything fixed EXCEPT the callback identity, which the test
 * drives directly. This pins the fix's own contract: the subscription is
 * keyed by auth/view/garage-id only; a parent re-render that changes ONLY
 * the onAccountRevoked identity must never re-subscribe. setGarage is the
 * module-level noop — mirroring production, where the feed receives the
 * referentially stable useState setter from useLocalStorageState.
 */
const stableNoop = () => {};

function CallbackIdentityHarness({ onAccountRevoked }: { onAccountRevoked: () => void }) {
  const [garage] = useState<any>(() => ({ ...CURRENT_DOC }));
  useGarageSync({
    isSessionReady: true,
    isAuthReady: true,
    user: { uid: 'user-1' },
    view: 'garage',
    garage,
    setGarage: stableNoop,
    delegate: null,
    setDelegate: stableNoop,
    selectedGarageForDetails: null,
    setSelectedGarageForDetails: stableNoop,
    onAccountRevoked,
  });
  return null;
}

describe('garage feed listener churn (owner debug export 2026-12-02)', () => {
  beforeEach(() => {
    installCachedSnapshotDelivery();
  });

  it('attaches the garages/{id} listener once for a stable target — no register/unregister storm', async () => {
    render(<ProductionWiringHarness />);

    // Let the first attach + its cached snapshot settle (this is the
    // moment the churn loop ignites).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Sample attach growth across sequential act windows. The churn loop
    // re-attaches on EVERY render (one cycle per event-loop turn), so an
    // unhealthy build keeps climbing without bound (the owner's capture
    // showed ~1,400 pairs/second in a real browser); a healthy build
    // stays at exactly 1 attach for a stable subscription target.
    for (let window = 0; window < 6; window++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }

    const attaches = serviceMocks.subscribeToGarage.mock.calls.length;
    expect(
      attaches,
      `expected ≤3 attaches for a stable garages/{id} target, got ${attaches} — ` +
        'the snapshot→setGarage→unstable-onAccountRevoked→re-subscribe churn loop is back'
    ).toBeLessThanOrEqual(3);
  }, 15_000);

  it('does not re-subscribe when ONLY the onAccountRevoked identity changes', async () => {
    const { rerender } = render(<CallbackIdentityHarness onAccountRevoked={() => {}} />);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const afterFirstAttach = serviceMocks.subscribeToGarage.mock.calls.length;
    expect(afterFirstAttach).toBe(1);

    // A parent re-render hands the hook a NEW callback identity (exactly
    // what the real handleAccountRevoked→handleLogout chain does on every
    // garage-state update). The subscription must not notice.
    rerender(<CallbackIdentityHarness onAccountRevoked={() => {}} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(serviceMocks.subscribeToGarage.mock.calls.length).toBe(afterFirstAttach);
  }, 15_000);
});
