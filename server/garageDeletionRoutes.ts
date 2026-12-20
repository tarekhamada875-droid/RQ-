/**
 * Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import { mapDomainErrorToStatus } from './routes/helpers';
import { validateId } from './validation';
import {
  claimGarageDeletionDoor,
  markGarageDeletionFailedDoor,
  processGarageDeletionStepDoor
} from './db/writePort/garageDeletionWrites';
import { firstRow } from './db/repos/rows';
import type { ErrorLike } from './errors';
import type { WorkerContext, WorkerUser } from './cloudflareWorker';

function deletionRateLimitScope(context: WorkerContext, user: WorkerUser | undefined): { actorKey: string } {
  const environment = String(context.env?.ENVIRONMENT || 'production').trim() || 'production';
  const actor = user?.uid || context.req.header('cf-connecting-ip') || context.req.header('x-forwarded-for') || 'unknown';
  return {
    actorKey: environment === 'production' ? String(actor) : `${environment}:${actor}`
  };
}

export async function startGarageDeletionRoute(context: WorkerContext) {
  try {
    const user = context.get('user');
    const body = await context.req.json().catch(() => ({}));
    const garageId = validateId(body?.garageId, 'garageId', true);

    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!context.env.DB) return context.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const claim = await claimGarageDeletionDoor(context.env.DB, {
      garageId,
      callerRole: user?.role,
      callerUid: user?.uid,
      actorKey: deletionRateLimitScope(context, user).actorKey
    });
    if (claim.kind === 'forbidden') {
      return context.json({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Admin role required', statusCode: 403 }, 403);
    }
    if (claim.kind === 'not_found') {
      return context.json({ success: false, code: 'GARAGE_NOT_FOUND', error: 'GARAGE_NOT_FOUND', statusCode: 404 }, 404);
    }
    if (claim.kind === 'already_deleted') {
      return context.json({ success: true, alreadyDeleted: true });
    }
    if (claim.kind === 'in_progress') {
      return context.json({
        success: false,
        code: 'GARAGE_DELETION_STILL_RUNNING',
        error: 'GARAGE_DELETION_STILL_RUNNING',
        statusCode: 409
      }, 409);
    }
    if (claim.kind === 'rate_limited') {
      context.header('Retry-After', String(claim.retryAfterSeconds));
      return context.json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'RATE_LIMIT_EXCEEDED',
        statusCode: 429,
        retryAfterSeconds: claim.retryAfterSeconds
      }, 429);
    }

    return context.json({
      success: true,
      garageId,
      status: 'running',
      phase: 'preparing',
      processedRecords: claim.processedRecords,
      jobToken: claim.claimToken
    }, 202);
  } catch (error: unknown) {
    console.error('[Worker GarageDeletion] Start failed:', error);
    const { statusCode, code, message } = mapDomainErrorToStatus(error);
    return context.json({ success: false, code, error: message, statusCode }, statusCode);
  }
}

export async function advanceGarageDeletionRoute(context: WorkerContext) {
  const user = context.get('user');
  const body = await context.req.json().catch(() => ({}));
  let garageId = '';
  try {
    garageId = validateId(body?.garageId, 'garageId', true);
  } catch (error: unknown) {
    const { statusCode, code, message } = mapDomainErrorToStatus(error);
    return context.json({ success: false, code, error: message, statusCode }, statusCode);
  }
  const jobToken = typeof body?.jobToken === 'string' ? body.jobToken : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobToken)) {
    return context.json({ success: false, code: 'INVALID_DELETION_JOB_TOKEN', error: 'INVALID_DELETION_JOB_TOKEN', statusCode: 400 }, 400);
  }

  try {
    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!context.env.DB) return context.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const step = await processGarageDeletionStepDoor(context.env.DB, garageId, jobToken, {
      uid: user?.uid,
      role: user?.role,
      displayName: user?.displayName
    });
    return context.json({ success: true, garageId, ...step });
  } catch (error: unknown) {
    if ((error as ErrorLike | null | undefined)?.message === 'GARAGE_DELETION_IN_PROGRESS') {
      return context.json({ success: false, code: 'GARAGE_DELETION_STILL_RUNNING', error: 'GARAGE_DELETION_STILL_RUNNING', statusCode: 409 }, 409);
    }

    const message = typeof (error as ErrorLike | null | undefined)?.message === 'string' ? (error as ErrorLike).message : '';
    const errorCode = message === 'GARAGE_DELETION_TARGET_CHANGED'
      ? 'GARAGE_DELETION_TARGET_CHANGED'
      : 'GARAGE_DELETION_FAILED';
    console.error('[Worker GarageDeletion] Step failed:', errorCode, error);
    // Firebase erasure PR 2 batch 8 (2026-12-08): D1-only failure marker.
    if (context.env.DB) {
      await markGarageDeletionFailedDoor(context.env.DB, garageId, jobToken, errorCode).catch((markError) => {
        console.error('[Worker GarageDeletion] Failed to persist failure state:', markError);
      });
    }
    const statusCode = errorCode === 'GARAGE_DELETION_TARGET_CHANGED' ? 409 : 500;
    return context.json({ success: false, code: errorCode, error: errorCode, statusCode }, statusCode);
  }
}

export async function readGarageDeletionStatusRoute(context: WorkerContext) {
  try {
    const garageId = validateId(context.req.query('garageId'), 'garageId', true);
    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!context.env.DB) return context.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const row = await firstRow(context.env.DB, 'SELECT * FROM garage_deletion_jobs WHERE id = ?', garageId);
    if (!row) {
      return context.json({ success: false, code: 'DELETION_JOB_NOT_FOUND', error: 'DELETION_JOB_NOT_FOUND', statusCode: 404 }, 404);
    }
    const expiresAtMs = row.leaseExpiresAt === null || row.leaseExpiresAt === undefined
      ? NaN
      : Number(row.leaseExpiresAt);
    const isStale = row.status === 'running' && Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
    const status = isStale ? 'stale' : (typeof row.status === 'string' ? row.status : 'unknown');
    return context.json({
      success: true,
      garageId,
      status,
      phase: isStale ? 'failed' : (row.phase || status),
      processedRecords: Number.isFinite(Number(row.processedRecords)) ? Math.max(0, Number(row.processedRecords)) : 0,
      errorCode: typeof row.errorCode === 'string' ? row.errorCode : null,
      retryable: status === 'failed' || status === 'stale'
    });
  } catch (error: unknown) {
    console.error('[Worker GarageDeletion] Status read failed:', error);
    const { statusCode, code, message } = mapDomainErrorToStatus(error);
    return context.json({ success: false, code, error: message, statusCode }, statusCode);
  }
}
