/**
 * Package write doors — the D1 backend of the subscription-package model
 * (owner decision 2026-12-19). Garages buy TIME, not credits.
 *
 * Money rule: the server is the single writer of package state. The phone
 * only ever learns the immutable expiry date. Activating a package extends
 * `garages.packageEndsAt` (stacking on remaining days), records the sale,
 * and pays the delegate's flat commission into the SAME unsettled accumulator
 * the existing settlement flow already pays out — no new money machinery.
 */
import { firstRow, type D1Db, type Row } from '../repos/rows';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertActivityLog } from '../repos/activityLogs';
import { insertDomainEventD1 } from '../repos/events';
import { nextPackageExpiry, packageDaysRemaining, parsePackageCatalogJson, type PackageDef } from '../../domain/packages';

export type PackageSaleEntry = {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string | null;
  packageName: string;
  days: number;
  priceEgp: number;
  commissionEgp: number;
  createdAt: number;
};

export type PackageRequestListEntry = {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string;
  delegateName: string;
  packageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  commissionEgp: number;
  status: string;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason: string | null;
};

function listEntryFromRequestRow(row: Row): PackageRequestListEntry {
  return {
    id: String(row.id),
    garageId: String(row.garageId ?? ''),
    garageName: typeof row.garageName === 'string' ? row.garageName : '',
    delegateId: String(row.delegateId ?? ''),
    delegateName: typeof row.delegateName === 'string' ? row.delegateName : '',
    packageId: String(row.packageId ?? ''),
    packageName: typeof row.packageName === 'string' ? row.packageName : '',
    days: Number(row.days ?? 0),
    priceEgp: Number(row.priceEgp ?? 0),
    commissionEgp: Number(row.commissionEgp ?? 0),
    status: String(row.status ?? 'pending'),
    createdAt: Number(row.createdAt ?? 0),
    reviewedAt: row.reviewedAt === null || row.reviewedAt === undefined ? null : Number(row.reviewedAt),
    rejectionReason: typeof row.rejectionReason === 'string' && row.rejectionReason ? row.rejectionReason : null
  };
}

export async function listPackagesD1(db: D1Db): Promise<PackageDef[]> {
  const row = await firstRow(db, 'SELECT packagesJson FROM system_config WHERE id = ?', 'global');
  return parsePackageCatalogJson(row?.packagesJson);
}

export async function savePackageCatalogD1(db: D1Db, packages: PackageDef[]): Promise<void> {
  const now = Date.now();
  const existing = await firstRow(db, 'SELECT id FROM system_config WHERE id = ?', 'global');
  if (existing) {
    await db.prepare('UPDATE system_config SET packagesJson = ?, updatedAt = ? WHERE id = ?')
      .bind(JSON.stringify(packages), now, 'global').run();
    return;
  }
  await db.prepare('INSERT INTO system_config (id, packagesJson, updatedAt) VALUES (?, ?, ?)')
    .bind('global', JSON.stringify(packages), now).run();
}

async function delegateNameOf(db: D1Db, delegateId: string): Promise<string> {
  const row = await firstRow(db, 'SELECT name FROM delegates WHERE id = ?', delegateId);
  return typeof row?.name === 'string' ? row.name : '';
}

interface ActivateArgs {
  garageId: string;
  packageId: string;
  delegateId?: string | null;
  actorUid: string | null;
  actorRole?: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type ActivatePackageOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'not-found'; error: string }
  | { status: 'ok'; resultData: Row };

/** The single write path that puts days on a garage. Every sale goes through here. */
export async function activatePackageDoor(db: D1Db, args: ActivateArgs): Promise<ActivatePackageOutcome> {
  const now = Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/admin/activate-package',
      actorUid: args.actorUid,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const garageRow = await firstRow(db, 'SELECT id, name, packageEndsAt, isDeleting FROM garages WHERE id = ?', args.garageId);
  if (!garageRow) return { status: 'not-found', error: 'GARAGE_NOT_FOUND' };
  if (Number(garageRow.isDeleting ?? 0) === 1) return { status: 'not-found', error: 'GARAGE_DELETION_IN_PROGRESS' };

  const packages = await listPackagesD1(db);
  const pkg = packages.find((candidate) => candidate.id === args.packageId);
  if (!pkg) return { status: 'not-found', error: 'PACKAGE_NOT_FOUND' };

  const newEndsAt = nextPackageExpiry(garageRow.packageEndsAt, pkg.days, now);
  const daysRemaining = packageDaysRemaining(newEndsAt, now);
  const delegateId = args.delegateId?.trim() || null;
  const commission = delegateId ? pkg.delegateCommissionEgp : 0;
  const delegateName = delegateId ? await delegateNameOf(db, delegateId) : '';

  await db.prepare(
    'UPDATE garages SET packageEndsAt = ?, packageId = ?, packageName = ?, updatedAt = ? WHERE id = ?'
  ).bind(newEndsAt, pkg.id, pkg.name, now, args.garageId).run();

  const saleId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await db.prepare(
    `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, commissionEgp, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(saleId, args.garageId, delegateId, pkg.id, pkg.name, pkg.days, pkg.priceEgp, commission, now).run();

  // The delegate's unsettled commission accumulates in the SAME field the
  // existing settle-account flow pays out (delegates.totalRechargedAmount).
  if (delegateId && commission > 0) {
    await db.prepare('UPDATE delegates SET totalRechargedAmount = totalRechargedAmount + ?, updatedAt = ? WHERE id = ?')
      .bind(commission, now, delegateId).run();
  }

  await insertActivityLog(db, {
    id: `log_${saleId}`,
    garageId: args.garageId,
    actionType: 'package_sold',
    actorUid: args.actorUid,
    actorRole: args.actorRole ?? 'admin',
    timestamp: now,
    payload: {
      packageName: pkg.name,
      packageId: pkg.id,
      days: pkg.days,
      amount: pkg.priceEgp,
      commission,
      packageEndsAt: newEndsAt,
      delegateId,
      delegateName
    }
  });

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'garage',
    aggregateId: args.garageId,
    eventType: 'package_activated',
    actorUid: args.actorUid ?? 'admin',
    actorRole: args.actorRole ?? 'admin',
    idempotencyKey: args.idempotencyKey ?? undefined,
    eventCollectionPath: `garages/${args.garageId}/events`,
    payload: {
      packageId: pkg.id,
      packageName: pkg.name,
      days: pkg.days,
      priceEgp: pkg.priceEgp,
      packageEndsAt: newEndsAt,
      delegateId
    }
  });

  const resultData: Row = {
    success: true,
    saleId,
    packageEndsAt: newEndsAt,
    daysRemaining,
    packageName: pkg.name,
    priceEgp: pkg.priceEgp,
    commissionEgp: commission
  };
  if (claimId) await saveIdempotencyResult(db, claimId, resultData);
  return { status: 'ok', resultData };
}

export async function createPackageRequestDoor(
  db: D1Db,
  args: { delegateId: string; garageId: string; packageId: string }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const now = Date.now();
  const garageRow = await firstRow(db, 'SELECT id, name, status FROM garages WHERE id = ?', args.garageId);
  if (!garageRow) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  if (String(garageRow.status ?? '') !== 'approved') return { ok: false, error: 'GARAGE_NOT_APPROVED' };

  const packages = await listPackagesD1(db);
  const pkg = packages.find((candidate) => candidate.id === args.packageId);
  if (!pkg) return { ok: false, error: 'PACKAGE_NOT_FOUND' };
  if (!pkg.availableToDelegates) return { ok: false, error: 'PACKAGE_NOT_AVAILABLE_TO_DELEGATES' };

  const duplicate = await firstRow(
    db,
    "SELECT id FROM package_requests WHERE delegateId = ? AND garageId = ? AND packageId = ? AND status = 'pending'",
    args.delegateId, args.garageId, args.packageId
  );
  if (duplicate) return { ok: false, error: 'REQUEST_ALREADY_PENDING' };

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await db.prepare(
    `INSERT INTO package_requests (id, delegateId, delegateName, garageId, garageName, packageId, packageName, days, priceEgp, commissionEgp, status, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).bind(
    id, args.delegateId, await delegateNameOf(db, args.delegateId), args.garageId,
    typeof garageRow.name === 'string' ? garageRow.name : '',
    pkg.id, pkg.name, pkg.days, pkg.priceEgp, pkg.delegateCommissionEgp, now
  ).run();
  return { ok: true, id };
}

export async function listDelegatePackageRequestsD1(db: D1Db, delegateId: string, limit = 50): Promise<PackageRequestListEntry[]> {
  const result = await db.prepare(
    'SELECT * FROM package_requests WHERE delegateId = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(delegateId, limit).all();
  return ((result.results || []) as Row[]).map(listEntryFromRequestRow);
}

export async function queryAdminPackageRequestsD1(db: D1Db, status: string, limit = 50): Promise<{ requests: PackageRequestListEntry[]; hasMore: boolean }> {
  const result = await db.prepare(
    'SELECT * FROM package_requests WHERE status = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(status, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return { requests: rows.slice(0, limit).map(listEntryFromRequestRow), hasMore };
}

export async function approvePackageRequestDoor(
  db: D1Db,
  args: { requestId: string; actorUid: string | null; idempotencyKey?: string | null }
): Promise<ActivatePackageOutcome | { status: 'request-not-found' } | { status: 'request-not-pending' }> {
  const now = Date.now();
  const requestRow = await firstRow(db, 'SELECT * FROM package_requests WHERE id = ?', args.requestId);
  if (!requestRow) return { status: 'request-not-found' };
  if (String(requestRow.status ?? '') !== 'pending') return { status: 'request-not-pending' };

  const outcome = await activatePackageDoor(db, {
    garageId: String(requestRow.garageId),
    packageId: String(requestRow.packageId),
    delegateId: String(requestRow.delegateId ?? '') || null,
    actorUid: args.actorUid,
    actorRole: 'admin',
    idempotencyKey: args.idempotencyKey,
    requestFingerprint: args.requestId
  });
  if (outcome.status !== 'ok') return outcome;

  await db.prepare('UPDATE package_requests SET status = ?, reviewedAt = ?, reviewedBy = ? WHERE id = ?')
    .bind('approved', now, args.actorUid ?? 'admin', args.requestId).run();
  return outcome;
}

export async function rejectPackageRequestDoor(
  db: D1Db,
  args: { requestId: string; reason: string | null; actorUid: string | null }
): Promise<{ status: 'request-not-found' } | { status: 'request-not-pending' } | { status: 'ok' }> {
  const now = Date.now();
  const requestRow = await firstRow(db, 'SELECT status FROM package_requests WHERE id = ?', args.requestId);
  if (!requestRow) return { status: 'request-not-found' };
  if (String(requestRow.status ?? '') !== 'pending') return { status: 'request-not-pending' };
  await db.prepare('UPDATE package_requests SET status = ?, rejectionReason = ?, reviewedAt = ?, reviewedBy = ? WHERE id = ?')
    .bind('rejected', args.reason, now, args.actorUid ?? 'admin', args.requestId).run();
  return { status: 'ok' };
}

export async function listPackageSalesD1(db: D1Db, limit = 50, createdBefore?: number | null): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean }> {
  const before = typeof createdBefore === 'number' && Number.isFinite(createdBefore) ? createdBefore : Date.now() + 1;
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId
     WHERE s.createdAt < ? ORDER BY s.createdAt DESC LIMIT ?`
  ).bind(before, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return {
    sales: rows.slice(0, limit).map((row) => ({
      id: String(row.id),
      garageId: String(row.garageId ?? ''),
      garageName: typeof row.garageName === 'string' && row.garageName ? row.garageName : String(row.garageId ?? ''),
      delegateId: row.delegateId === null || row.delegateId === undefined ? null : String(row.delegateId),
      packageName: typeof row.packageName === 'string' ? row.packageName : '',
      days: Number(row.days ?? 0),
      priceEgp: Number(row.priceEgp ?? 0),
      commissionEgp: Number(row.commissionEgp ?? 0),
      createdAt: Number(row.createdAt ?? 0)
    })),
    hasMore
  };
}

export async function totalPackageRevenueD1(db: D1Db): Promise<number> {
  const row = await firstRow(db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales');
  return Number(row?.total ?? 0);
}

/** One garage's own purchase history (the garage-side charge-history page). */
export async function listGaragePackageSalesD1(
  db: D1Db,
  garageId: string,
  limit = 50,
  createdBefore?: number | null
): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean }> {
  const before = typeof createdBefore === 'number' && Number.isFinite(createdBefore) ? createdBefore : Date.now() + 1;
  const result = await db.prepare(
    `SELECT id, garageId, delegateId, packageId, packageName, days, priceEgp, commissionEgp, createdAt
     FROM package_sales WHERE garageId = ? AND createdAt < ? ORDER BY createdAt DESC LIMIT ?`
  ).bind(garageId, before, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return {
    sales: rows.slice(0, limit).map((row) => ({
      id: String(row.id),
      garageId: String(row.garageId ?? garageId),
      garageName: garageId,
      delegateId: row.delegateId === null || row.delegateId === undefined ? null : String(row.delegateId),
      packageName: typeof row.packageName === 'string' ? row.packageName : '',
      days: Number(row.days ?? 0),
      priceEgp: Number(row.priceEgp ?? 0),
      commissionEgp: Number(row.commissionEgp ?? 0),
      createdAt: Number(row.createdAt ?? 0)
    })),
    hasMore
  };
}


/** One delegate's own sales history (the delegate-side sales record). */
export async function listDelegatePackageSalesD1(
  db: D1Db,
  delegateId: string,
  limit = 20,
  createdBefore?: number | null
): Promise<{ sales: Array<PackageSaleEntry & { garageName: string }>; hasMore: boolean }> {
  const before = typeof createdBefore === 'number' && Number.isFinite(createdBefore) ? createdBefore : Date.now() + 1;
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId
     WHERE s.delegateId = ? AND s.createdAt < ? ORDER BY s.createdAt DESC LIMIT ?`
  ).bind(delegateId, before, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return {
    sales: rows.slice(0, limit).map((row) => ({
      id: String(row.id),
      garageId: String(row.garageId ?? ''),
      garageName: typeof row.garageName === 'string' && row.garageName ? row.garageName : String(row.garageId ?? ''),
      delegateId,
      packageName: typeof row.packageName === 'string' ? row.packageName : '',
      days: Number(row.days ?? 0),
      priceEgp: Number(row.priceEgp ?? 0),
      commissionEgp: Number(row.commissionEgp ?? 0),
      createdAt: Number(row.createdAt ?? 0)
    })),
    hasMore
  };
}
