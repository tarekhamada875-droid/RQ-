import { describe, expect, it } from 'vitest';
import {
  ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS,
  authorizeVehicleGarageScope,
  canSubmitGarageApplication,
  canInvalidateAllSessions,
  canUpdateEntityPin,
  canManageDelegates,
  canManageGarageScopedData,
  canRunGarageMaintenance
} from './authorization';

describe('garage-scoped authorization policy', () => {
  it('preserves global admin access', () => {
    expect(canManageGarageScopedData({ role: 'admin', garageId: 'garage_other' }, 'garage_target')).toBe(true);
  });

  it('allows garage access only to the matching garage', () => {
    expect(canManageGarageScopedData({ role: 'garage', garageId: 'garage_target' }, 'garage_target')).toBe(true);
    expect(canManageGarageScopedData({ role: 'garage', garageId: 'garage_other' }, 'garage_target')).toBe(false);
  });

  it('denies unsupported roles, missing principals, and incomplete scope', () => {
    expect(canManageGarageScopedData({ role: 'delegate', garageId: 'garage_target' }, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData({ role: 'viewer', garageId: 'garage_target' }, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData({ role: 'worker', garageId: 'garage_target' }, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData({ role: 'anonymous', garageId: 'garage_target' }, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData({ role: 'garage' }, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData(undefined, 'garage_target')).toBe(false);
    expect(canManageGarageScopedData(null, 'garage_target')).toBe(false);
  });
});

describe('global delegate mutation authorization policy', () => {
  it('allows only Admin and denies Supervisor and other roles', () => {
    expect(canManageDelegates({ role: 'admin' })).toBe(true);
    expect(canManageDelegates({ role: 'supervisor' })).toBe(false);
    expect(canManageDelegates({ role: 'delegate' })).toBe(false);
    expect(canManageDelegates({ role: 'viewer' })).toBe(false);
    expect(canManageDelegates({ role: 'worker' })).toBe(false);
    expect(canManageDelegates(undefined)).toBe(false);
  });
});

describe('PIN update authorization policy', () => {
  it('limits PIN updates to Admin or the owning garage', () => {
    expect(canUpdateEntityPin({ role: 'admin' }, 'delegates', 'any-garage')).toBe(true);
    expect(canUpdateEntityPin({ role: 'garage', garageId: 'garage_target' }, 'garages', 'garage_target')).toBe(true);
    expect(canUpdateEntityPin({ role: 'garage', garageId: 'garage_target' }, 'garages', 'garage_other')).toBe(false);
    expect(canUpdateEntityPin({ role: 'delegate', garageId: 'garage_target' }, 'garages', 'garage_target')).toBe(false);
    expect(canUpdateEntityPin(undefined, 'garages', 'garage_target')).toBe(false);
  });
});

describe('admin maintenance authorization policy', () => {
  it.each([
    ['garage', { role: 'garage' }],
    ['delegate', { role: 'delegate' }],
    ['supervisor', { role: 'supervisor' }],
    ['missing principal', undefined],
    ['null principal', null]
  ])('denies session invalidation for %s', (_label, principal) => {
    expect(canInvalidateAllSessions(principal)).toBe(false);
  });

  it('allows only the admin role', () => {
    const admin = { role: 'admin' };
    expect(canInvalidateAllSessions(admin)).toBe(true);
    expect(canInvalidateAllSessions({ role: 'admin' })).toBe(true);
  });
});

describe('garage application authorization policy', () => {
  it('allows administrators and every delegate only', () => {
    expect(canSubmitGarageApplication({ role: 'admin' })).toBe(true);
    expect(canSubmitGarageApplication({ role: 'delegate' })).toBe(true);
    for (const role of ['garage', 'supervisor', 'backend-operator', 'viewer', 'worker', 'unknown']) {
      expect(canSubmitGarageApplication({ role })).toBe(false);
    }
    expect(canSubmitGarageApplication(undefined)).toBe(false);
    expect(canSubmitGarageApplication(null)).toBe(false);
  });
});

describe('garage reconciliation and projection maintenance authorization', () => {
  it.each(ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS)('allows admins to run %s', (operation) => {
    expect(canRunGarageMaintenance({ role: 'admin' }, operation)).toBe(true);
  });

  it.each(ADMIN_ONLY_GARAGE_MAINTENANCE_OPERATIONS)('denies non-admins from running %s', (operation) => {
    for (const role of ['garage', 'delegate', 'supervisor', 'backend-operator', 'viewer', 'worker']) {
      expect(canRunGarageMaintenance({ role }, operation)).toBe(false);
    }
    expect(canRunGarageMaintenance(undefined, operation)).toBe(false);
    expect(canRunGarageMaintenance(null, operation)).toBe(false);
  });
});

describe('vehicle operation garage-scope authorization', () => {
  it('uses the session garage for garage owners and permits only a matching requested scope', () => {
    expect(authorizeVehicleGarageScope({ role: 'garage', garageId: 'garage_1' }, undefined)).toEqual({
      allowed: true,
      garageId: 'garage_1'
    });
    expect(authorizeVehicleGarageScope({ role: 'garage', garageId: 'garage_1' }, 'garage_1')).toEqual({
      allowed: true,
      garageId: 'garage_1'
    });
    expect(authorizeVehicleGarageScope({ role: 'garage', garageId: 'garage_1' }, 'garage_2')).toEqual({
      allowed: false,
      reason: 'garage_scope_mismatch'
    });
  });

  it('preserves the distinct missing-session-garage denial', () => {
    expect(authorizeVehicleGarageScope({ role: 'garage' }, 'garage_1')).toEqual({
      allowed: false,
      reason: 'garage_id_missing'
    });
  });

  it('allows admins to target the requested garage and denies unsupported roles', () => {
    expect(authorizeVehicleGarageScope({ role: 'admin' }, 'garage_2')).toEqual({
      allowed: true,
      garageId: 'garage_2'
    });
    expect(authorizeVehicleGarageScope({ role: 'admin' }, undefined)).toEqual({
      allowed: true,
      garageId: undefined
    });
    for (const role of ['delegate', 'supervisor', 'backend-operator']) {
      expect(authorizeVehicleGarageScope({ role, garageId: 'garage_1' }, 'garage_1')).toEqual({
        allowed: false,
        reason: 'role_not_authorized'
      });
    }
    expect(authorizeVehicleGarageScope(undefined, undefined)).toEqual({
      allowed: false,
      reason: 'role_not_authorized'
    });
  });
});
