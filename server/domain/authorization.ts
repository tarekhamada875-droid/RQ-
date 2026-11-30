export type AuthorizationPrincipal = Readonly<{
  role?: unknown;
  garageId?: unknown;
  entityId?: unknown;
}>;

export type VehicleGarageScopeDecision =
  | Readonly<{ allowed: true; garageId: unknown }>
  | Readonly<{ allowed: false; reason: 'garage_id_missing' | 'garage_scope_mismatch' | 'role_not_authorized' }>;

export function authorizeVehicleGarageScope(
  principal: AuthorizationPrincipal | null | undefined,
  requestedGarageId: unknown
): VehicleGarageScopeDecision {
  if (principal?.role === 'admin') {
    return {
      allowed: true,
      garageId: requestedGarageId
    };
  }

  if (principal?.role !== 'garage') {
    return { allowed: false, reason: 'role_not_authorized' };
  }

  if (typeof principal.garageId !== 'string' || !principal.garageId) {
    return { allowed: false, reason: 'garage_id_missing' };
  }
  if (requestedGarageId && requestedGarageId !== principal.garageId) {
    return { allowed: false, reason: 'garage_scope_mismatch' };
  }

  return { allowed: true, garageId: principal.garageId };
}

// Owner decision 2026-11-30 (D5 diary retirement): the reconciliation and
// rebuild-projections operations are gone — both derived their math from the
// retired movement-events diary, and their endpoints left with it. The
// event-independent recalculation of cars-inside stays.
export const ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS = [
  'recalculate-cars-inside'
] as const;

export type GarageMaintenanceOperation = typeof ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS[number];

export function canRunGarageMaintenance(
  principal: AuthorizationPrincipal | null | undefined,
  operation: GarageMaintenanceOperation
): boolean {
  return principal?.role === 'admin' && ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS.includes(operation);
}

export function canInvalidateAllSessions(principal: AuthorizationPrincipal | null | undefined): boolean {
  return principal?.role === 'admin';
}

/**
 * Deletion-state guard shared by every route that writes garage-owned data
 * (A4, 2026-11-30). While a garage deletion is in progress (isDeleting on
 * the garage doc), NO mutating route may write into the garage's
 * subcollections or garage-owned collections — otherwise a write that lands
 * after the deletion job has swept that collection recreates an orphan doc
 * that nothing will ever clean up. Check-in enforces the same rule through
 * decideVehicleCheckIn; this is the shared decision for every other path
 * (check-out, subscribers, credit grants, vehicle delete/refund, garage
 * update, recalculate/rebuild). The error message must stay
 * GARAGE_DELETION_IN_PROGRESS — mapDomainErrorToStatus turns it into 409.
 */
export function canMutateGarageOwnedData(garage: Readonly<{ isDeleting?: unknown }> | null | undefined): boolean {
  return garage?.isDeleting !== true;
}

export function canUpdateAdminPin(principal: AuthorizationPrincipal | null | undefined): boolean {
  return principal?.role === 'admin';
}

export function canViewFinancialReport(principal: AuthorizationPrincipal | null | undefined): boolean {
  return principal?.role === 'admin';
}

export function canSubmitGarageApplication(principal: AuthorizationPrincipal | null | undefined): boolean {
  return principal?.role === 'admin' || principal?.role === 'delegate';
}

/** Delegate records are global administrative data and are managed by Admin only. */
export function canManageDelegates(principal: AuthorizationPrincipal | null | undefined): boolean {
  return principal?.role === 'admin';
}

/**
 * Decides whether a principal may manage garage-scoped records.
 *
 * This pure policy intentionally preserves the current route contract:
 * admins are global, while garage owners are scoped to their garage.
 */
export function canManageGarageScopedData(
  principal: AuthorizationPrincipal | null | undefined,
  targetGarageId: string,
): boolean {
  if (!principal) return false;
  if (principal.role === 'admin') return true;
  return principal.role === 'garage' && principal.garageId === targetGarageId;
}

/**
 * Resolves the garage scope used by garage-owner handlers.
 *
 * This intentionally mirrors the pre-H2 route behavior: an explicit garageId
 * wins, while garage principals may fall back to their entityId. It is kept
 * pure so Hono handlers and tests can share the decision without
 * importing HTTP or Firestore code.
 */
export function resolveGarageOwnerGarageId(
  principal: AuthorizationPrincipal | null | undefined,
): string | null {
  if (typeof principal?.garageId === 'string' && principal.garageId) return principal.garageId;
  if (principal?.role === 'garage' && typeof principal.entityId === 'string' && principal.entityId) {
    return principal.entityId;
  }
  return null;
}

/** Admins manage all PINs; garage owners manage only their own garage. */
export function canUpdateEntityPin(
  principal: AuthorizationPrincipal | null | undefined,
  entityType: unknown,
  targetGarageId: unknown,
): boolean {
  if (principal?.role === 'admin') return true;
  if (principal?.role !== 'garage') return false;
  if (entityType !== 'garages') return false;
  if (typeof targetGarageId !== 'string' || !targetGarageId) return false;
  return resolveGarageOwnerGarageId(principal) === targetGarageId;
}

export {};

export type ActiveAdminSession = Readonly<{
  isActive?: unknown;
  sessionId?: unknown;
}>;

export function canClaimAdminSession(input: Readonly<{
  hasValidAdminPin: boolean;
  activeSession: ActiveAdminSession | null;
  requestedSessionId: string;
}>): boolean {
  if (input.hasValidAdminPin) return true;
  return input.activeSession?.isActive === true && input.activeSession.sessionId === input.requestedSessionId;
}

export function canReleaseSession(input: Readonly<{
  actorUid: unknown;
  targetUid: unknown;
  isActiveAdmin: boolean;
}>): boolean {
  if (input.actorUid === input.targetUid) return true;
  return input.isActiveAdmin;
}
