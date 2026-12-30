/**
 * Garage deletion write doors — D1 counterparts of the claim/step/fail
 * engine in server/adapters/garageDeletionAdapter.ts and
 * garageDeletionCleanupAdapter.ts (Phase 3 PR 8). Same contracts: the
 * claim stamps isDeleting on the garage (the A4 money fence every other
 * door checks) and holds a client-steps lease; each step deletes at most
 * one page of garage-owned rows and persists progress with the lease
 * renewal; finalization writes the audit log, retires nothing extra, and
 * completes the job. Bulk PIN deletion still retires the PIN permanently
 * ("used once, never again" — no grace period for entity deletion).
 */
import { firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import {
  decideGarageDeletion,
  GARAGE_DELETION_LEASE_MS,
  isGarageDeletionClaimActive,
  type GarageDeletionGarageState,
  type GarageDeletionJobState
} from '../../domain/garageDeletion';
import { insertActivityLogStmt } from '../repos/activityLogs';
import { buildActivityLogEntry } from '../../activityLogWriter';

export type GarageDeletionClaim =
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_deleted' }
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  | {
      readonly kind: 'claimed';
      readonly garageName: string;
      readonly claimToken: string;
      readonly processedRecords: number;
    };

const GARAGE_DELETION_RATE_LIMIT_MAX_STARTS = 3;
const GARAGE_DELETION_RATE_LIMIT_WINDOW_MS = 60_000;
const GARAGE_DELETE_PAGE_SIZE = 200;
const GARAGE_DELETE_LEASE_MS = 5 * 60 * 1000;

async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function jobRowToState(row: Row | null): GarageDeletionJobState {
  if (!row) return { exists: false };
  return {
    exists: true,
    ...(typeof row.status === 'string' ? { status: row.status } : {}),
    ...(typeof row.garageName === 'string' ? { garageName: row.garageName } : {}),
    ...(row.updatedAt !== undefined && row.updatedAt !== null ? { updatedAt: row.updatedAt } : {}),
    ...(row.leaseExpiresAt !== undefined && row.leaseExpiresAt !== null ? { leaseExpiresAt: row.leaseExpiresAt } : {})
  };
}

function guardedDeletionJobUpdateStmt(
  db: D1Db,
  garageId: string,
  claimToken: string,
  nowMs: number,
  setClause: string,
  params: unknown[],
): D1PreparedStatement {
  return db.prepare(
    `UPDATE garage_deletion_jobs SET ${setClause}
     WHERE id = ? AND status = 'running' AND leaseToken = ?
       AND (
         leaseExpiresAt > ?
         OR (leaseExpiresAt IS NULL AND updatedAt > ?)
       )`,
  ).bind(
    ...params,
    garageId,
    claimToken,
    nowMs,
    nowMs - GARAGE_DELETION_LEASE_MS,
  );
}

async function updateGuardedDeletionJob(
  db: D1Db,
  garageId: string,
  claimToken: string,
  nowMs: number,
  setClause: string,
  params: unknown[],
): Promise<void> {
  const result = await guardedDeletionJobUpdateStmt(db, garageId, claimToken, nowMs, setClause, params).run();
  if ((result.meta.changes ?? 0) !== 1) throw new Error('GARAGE_DELETION_IN_PROGRESS');
}

export async function claimGarageDeletionDoor(
  db: D1Db,
  args: {
    garageId: string;
    callerRole?: string;
    callerUid?: string;
    actorKey: string;
    now?: number;
  }
): Promise<GarageDeletionClaim> {
  const nowMs = args.now ?? Date.now();
  const garageRow = await firstRow(db, 'SELECT * FROM garages WHERE id = ?', args.garageId);
  const jobRow = await firstRow(db, 'SELECT * FROM garage_deletion_jobs WHERE id = ?', args.garageId);
  const jobState = jobRowToState(jobRow);
  const decision = decideGarageDeletion(
    { callerRole: args.callerRole, garageId: args.garageId },
    { exists: garageRow !== null, name: typeof garageRow?.name === 'string' ? garageRow.name : '' } as GarageDeletionGarageState,
    jobState
  );

  if (decision.ok === false) {
    return decision.error === 'FORBIDDEN_ADMIN_REQUIRED' ? { kind: 'forbidden' } : { kind: 'not_found' };
  }
  if (decision.value.kind === 'already_deleted') return { kind: 'already_deleted' };

  const processedRecords = Number.isFinite(Number(jobRow?.processedRecords))
    ? Math.max(0, Number(jobRow?.processedRecords))
    : 0;
  const jobGarageName = typeof jobRow?.garageName === 'string' ? jobRow.garageName : '';
  const garageName = typeof garageRow?.name === 'string'
    ? garageRow.name
    : (jobGarageName || decision.value.garageName || args.garageId);

  if (isGarageDeletionClaimActive(jobState, nowMs)) {
    if (jobRow?.executionMode === 'client_steps' && typeof jobRow?.leaseToken === 'string' && jobRow.leaseToken) {
      return { kind: 'claimed', garageName, claimToken: jobRow.leaseToken, processedRecords };
    }
    return { kind: 'in_progress' };
  }

  const rateLimitId = await sha256Hex(`garage-delete:${args.actorKey}`);
  const rateRow = await firstRow(db, 'SELECT * FROM rate_limits WHERE id = ?', rateLimitId);
  const resetAt = Number(rateRow?.resetAt);
  const storedCount = Number(rateRow?.count);
  const activeWindow = Number.isFinite(resetAt) && nowMs <= resetAt;
  const count = Number.isFinite(storedCount) ? Math.max(0, storedCount) : 0;
  if (activeWindow && count >= GARAGE_DELETION_RATE_LIMIT_MAX_STARTS) {
    return {
      kind: 'rate_limited',
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - nowMs) / 1000))
    };
  }
  const nextResetAt = activeWindow ? resetAt : nowMs + GARAGE_DELETION_RATE_LIMIT_WINDOW_MS;
  await runStmt(
    db,
    `INSERT INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET count = excluded.count, resetAt = excluded.resetAt, expiresAt = excluded.expiresAt`,
    rateLimitId,
    activeWindow ? count + 1 : 1,
    nextResetAt,
    nextResetAt
  );

  const resumeAudit = (jobState.status === 'running' || jobState.status === 'failed')
    && typeof jobRow?.auditLogId === 'string';
  const auditLogId = resumeAudit ? String(jobRow!.auditLogId) : `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const storedStartedAt = Number(jobRow?.startedAt);
  const startedAt = Number.isFinite(storedStartedAt) && storedStartedAt > 0 ? storedStartedAt : nowMs;
  const storedStartedBy = typeof jobRow?.startedBy === 'string' && jobRow.startedBy ? jobRow.startedBy : null;
  const startedBy = storedStartedBy ?? args.callerUid ?? null;
  const storedCollectionIndex = Number(jobRow?.cleanupCollectionIndex);
  const cleanupCollectionIndex = Number.isFinite(storedCollectionIndex)
    ? Math.max(0, Math.floor(storedCollectionIndex))
    : 0;
  const claimToken = globalThis.crypto.randomUUID();
  const storedCreatedAt = Number(jobRow?.createdAt);
  const createdAt = Number.isFinite(storedCreatedAt) && storedCreatedAt > 0 ? storedCreatedAt : nowMs;

  if (garageRow) {
    await runStmt(
      db,
      'UPDATE garages SET isDeleting = 1, deletionStartedAt = ?, deletionStartedBy = ? WHERE id = ?',
      startedAt, startedBy, args.garageId
    );
  }
  await runStmt(
    db,
    `INSERT INTO garage_deletion_jobs (id, garageId, garageName, auditLogId, status, phase, executionMode,
       cleanupCollectionIndex, processedRecords, errorCode, startedAt, startedBy, leaseToken, leaseExpiresAt, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'running', 'preparing', 'client_steps', ?, ?, NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET garageName = excluded.garageName, auditLogId = excluded.auditLogId,
       status = 'running', phase = 'preparing', executionMode = 'client_steps',
       cleanupCollectionIndex = excluded.cleanupCollectionIndex, processedRecords = excluded.processedRecords,
       errorCode = NULL, startedAt = excluded.startedAt, startedBy = excluded.startedBy,
       leaseToken = excluded.leaseToken, leaseExpiresAt = excluded.leaseExpiresAt, updatedAt = excluded.updatedAt`,
    args.garageId, args.garageId, garageName, auditLogId,
    cleanupCollectionIndex, processedRecords, startedAt, startedBy, claimToken,
    nowMs + GARAGE_DELETION_LEASE_MS, createdAt, nowMs
  );

  return { kind: 'claimed', garageName, claimToken, processedRecords };
}

export async function markGarageDeletionFailedDoor(
  db: D1Db,
  garageId: string,
  claimToken: string,
  errorCode = 'GARAGE_DELETION_FAILED'
): Promise<void> {
  await runStmt(
    db,
    `UPDATE garage_deletion_jobs SET status = 'failed', phase = 'failed', errorCode = ?,
       updatedAt = ?, leaseToken = NULL, leaseExpiresAt = NULL
     WHERE id = ? AND status = 'running' AND leaseToken = ?`,
    errorCode, Date.now(), garageId, claimToken
  );
}

export interface GarageDeletionStepResult {
  readonly status: 'running' | 'completed';
  readonly phase: 'deleting' | 'finalizing' | 'complete';
  readonly processedRecords: number;
  readonly deletedThisStep: number;
  /** Collections fully swept so far, and the total sweep list size — the
   *  honest progress unit for the admin delete bar (row counts are unknown
   *  without counting, so collections-swept is the real fraction). */
  readonly sweepIndex?: number;
  readonly sweepTotal?: number;
}

export interface GarageDeletionActor {
  readonly uid?: string;
  readonly role?: string;
  readonly displayName?: string;
}

/**
 * The deletion cleanup contract: every garage-owned store the Worker
 * writes appears here. daily_counts/dashboard_summary have no D1 table
 * (nothing to sweep); fs's garage_sessions collection is the unified D1
 * sessions table keyed by (role='garage', entityId).
 */
const SWEEP_TARGETS: ReadonlyArray<{ table: string; where: string; keyColumns?: ReadonlyArray<string> }> = [
  { table: 'subscribers', where: 'garageId = ?' },
  { table: 'daily_stats', where: 'garageId = ?', keyColumns: ['garageId', 'dateId'] },
  { table: 'events', where: 'garageId = ?' },
  { table: 'maintained_summary', where: 'garageId = ?', keyColumns: ['garageId', 'docId'] },
  { table: 'activity_logs', where: 'garageId = ?' },
  { table: 'sessions', where: "role = 'garage' AND entityId = ?", keyColumns: ['role', 'uid', 'sessionId'] },
  { table: 'private_pins', where: "entityId = ? AND entityType = 'garages'" },
  { table: 'pin_reservations', where: "entityId = ? AND entityType = 'garages'" }
];

export async function processGarageDeletionStepDoor(
  db: D1Db,
  garageId: string,
  claimToken: string,
  actor: GarageDeletionActor,
  now?: number
): Promise<GarageDeletionStepResult> {
  const nowMs = now ?? Date.now();
  const job = await firstRow(db, 'SELECT * FROM garage_deletion_jobs WHERE id = ?', garageId);

  if (!job) throw new Error('GARAGE_DELETION_IN_PROGRESS');
  if (job.status === 'completed') {
    return {
      status: 'completed',
      phase: 'complete',
      processedRecords: Math.max(0, Number(job.processedRecords) || 0),
      deletedThisStep: 0,
      sweepIndex: SWEEP_TARGETS.length,
      sweepTotal: SWEEP_TARGETS.length
    };
  }
  if (
    job.status !== 'running'
    || job.leaseToken !== claimToken
    || !isGarageDeletionClaimActive(jobRowToState(job), nowMs)
  ) {
    throw new Error('GARAGE_DELETION_IN_PROGRESS');
  }

  const storedIndex = Number(job.cleanupCollectionIndex);
  let collectionIndex = Number.isFinite(storedIndex)
    ? Math.max(0, Math.min(SWEEP_TARGETS.length, Math.floor(storedIndex)))
    : 0;
  const processedRecords = Number.isFinite(Number(job.processedRecords))
    ? Math.max(0, Number(job.processedRecords))
    : 0;

  for (; collectionIndex < SWEEP_TARGETS.length; collectionIndex += 1) {
    const target = SWEEP_TARGETS[collectionIndex];
    const page = await db.prepare(`SELECT * FROM ${target.table} WHERE ${target.where} LIMIT ?`)
      .bind(garageId, GARAGE_DELETE_PAGE_SIZE)
      .all();
    const rows = (page.results || []) as Row[];
    if (rows.length === 0) continue;

    for (const row of rows) {
      // Permanent PIN retirement: bulk-deleting a private_pins doc also
      // writes a retired_pins entry so that PIN can never be reused.
      if (target.table === 'private_pins') {
        const lookupHash = typeof row.pinLookupHash === 'string' ? row.pinLookupHash : '';
        if (lookupHash) {
          await runStmt(
            db,
            `INSERT INTO retired_pins (id, lookupHash, lastEntityId, lastEntityType, retiredAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET lastEntityId = excluded.lastEntityId,
               lastEntityType = excluded.lastEntityType, retiredAt = excluded.retiredAt, updatedAt = excluded.updatedAt`,
            lookupHash, lookupHash, row.entityId || garageId, row.entityType || 'garages', nowMs, nowMs
          );
        }
      }
    }
    const idColumns = target.keyColumns ?? ['id'];
    for (const row of rows) {
      await runStmt(
        db,
        `DELETE FROM ${target.table} WHERE ${idColumns.map((column) => `${column} = ?`).join(' AND ')}`,
        ...idColumns.map((column) => row[column])
      );
    }
    const nextProcessedRecords = processedRecords + rows.length;
    await updateGuardedDeletionJob(
      db,
      garageId,
      claimToken,
      nowMs,
      `status = 'running', phase = 'deleting', cleanupCollectionIndex = ?,
       processedRecords = ?, errorCode = NULL, updatedAt = ?, leaseExpiresAt = ?`,
      [collectionIndex, nextProcessedRecords, nowMs, nowMs + GARAGE_DELETE_LEASE_MS],
    );
    return {
      status: 'running',
      phase: 'deleting',
      processedRecords: nextProcessedRecords,
      deletedThisStep: rows.length,
      sweepIndex: collectionIndex + 1,
      sweepTotal: SWEEP_TARGETS.length
    };
  }

  if (job.phase !== 'finalizing') {
    await updateGuardedDeletionJob(
      db,
      garageId,
      claimToken,
      nowMs,
      `status = 'running', phase = 'finalizing',
       cleanupCollectionIndex = ?, updatedAt = ?, leaseExpiresAt = ?`,
      [SWEEP_TARGETS.length, nowMs, nowMs + GARAGE_DELETE_LEASE_MS],
    );
    return { status: 'running', phase: 'finalizing', processedRecords, deletedThisStep: 0, sweepIndex: SWEEP_TARGETS.length, sweepTotal: SWEEP_TARGETS.length };
  }

  const garageRow = await firstRow(db, 'SELECT * FROM garages WHERE id = ?', garageId);
  if (garageRow && !garageRow.isDeleting) {
    throw new Error('GARAGE_DELETION_TARGET_CHANGED');
  }

  const garageName = typeof job.garageName === 'string' && job.garageName
    ? job.garageName
    : garageId;
  const fallbackAuditLogId = `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const auditLogId = typeof job.auditLogId === 'string' && job.auditLogId
    ? job.auditLogId
    : fallbackAuditLogId;

  const activityEntry = buildActivityLogEntry({
    garageId,
    garageName,
    staffId: actor.uid || null,
    staffName: actor.displayName || '\u0627\u0644\u0625\u062f\u0627\u0631\u0629',
    actionType: 'garage_delete',
    plateNumber: `\u062d\u0630\u0641 \u062c\u0631\u0627\u062c: ${garageName}`,
    timestamp: new Date(nowMs),
    amount: 0,
    details: {
      deletedByRole: actor.role || 'admin',
      deletedByUid: actor.uid || null
    }
  });
  const finalizationGuard = `
    EXISTS (SELECT 1 FROM garage_deletion_jobs WHERE id = ? AND status = 'completed')
    AND EXISTS (
      SELECT 1 FROM activity_logs
      WHERE id = ? AND garageId = ? AND actionType = 'garage_delete'
    )
  `;
  const finalizationGuardParams = [garageId, auditLogId, garageId];
  const statements: D1PreparedStatement[] = [
    guardedDeletionJobUpdateStmt(
      db,
      garageId,
      claimToken,
      nowMs,
      `status = 'completed', phase = 'complete', processedRecords = ?,
       errorCode = NULL, updatedAt = ?, leaseToken = NULL, leaseExpiresAt = NULL, extraJson = ?`,
      [processedRecords, nowMs, JSON.stringify({ completedAt: nowMs, completedBy: actor.uid || null })],
    ),
    insertActivityLogStmt(db, {
      id: auditLogId,
      garageId,
      actionType: 'garage_delete',
      actorUid: actor.uid || null,
      actorRole: actor.role || 'admin',
      timestamp: nowMs,
      expireAt: activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt),
      payload: {
        garageName: activityEntry.garageName,
        staffId: activityEntry.staffId,
        staffName: activityEntry.staffName,
        plateNumber: activityEntry.plateNumber,
        amount: activityEntry.amount,
        details: activityEntry.details
      }
    }, { sql: 'changes() = 1', params: [] }),
    db.prepare(`DELETE FROM package_sales WHERE garageId = ? AND ${finalizationGuard}`)
      .bind(garageId, ...finalizationGuardParams),
    db.prepare(`DELETE FROM package_requests WHERE garageId = ? AND ${finalizationGuard}`)
      .bind(garageId, ...finalizationGuardParams),
    db.prepare(`DELETE FROM garages WHERE id = ? AND ${finalizationGuard}`)
      .bind(garageId, ...finalizationGuardParams),
  ];
  const results = await db.batch(statements);
  if (Number(results[0]?.meta.changes ?? 0) !== 1) {
    throw new Error('GARAGE_DELETION_IN_PROGRESS');
  }

  return {
    status: 'completed',
    phase: 'complete',
    processedRecords,
    deletedThisStep: 0,
    sweepIndex: SWEEP_TARGETS.length,
    sweepTotal: SWEEP_TARGETS.length
  };
}
