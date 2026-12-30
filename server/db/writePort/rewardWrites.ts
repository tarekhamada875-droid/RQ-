/**
 * Reward write statements — referral days and delegate spending bonuses,
 * granted by the server right after a paid sale lands (owner decision
 * 2026-12-17). Counters live on the buying garage:
 *   * `referralRewardDaysGranted` — reward days its referrer already earned
 *     from this garage's purchases (only sales after `referredAt` count).
 *   * `delegateBonusCount` — 50-EGP bonuses already paid for this garage's
 *     lifetime spend (only garages with `createdByDelegateId` pay).
 * Eligible = floor(progress / step); the delta over the counter is granted
 * now, so a failed grant is simply retried on the next sale.
 *
 * Recipe (all statements commit in one atomic batch with the sale):
 *   1. Grant the referrer reward days with a compare-and-swap on their
 *      expiry, so a concurrent sale can never overwrite it.
 *   2. Safety bell: if that update changed 0 rows (a concurrent sale moved
 *      the referrer's expiry), re-insert the already-claimed sale id. The
 *      resulting UNIQUE error rolls back the whole batch, and the caller
 *      retries the activation instead of granting a reward without days.
 *   3. Write the reward activity log and advance the counters, only when
 *      the previous steps actually landed.
 */
import { firstRow, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { insertActivityLogStmt } from '../repos/activityLogs';
import { packageExpiryFrom, REFERRAL_REWARD_DAYS_PER, DELEGATE_BONUS_STEP_EGP, DELEGATE_BONUS_EGP, type PackageDef } from '../../domain/packages';

export async function buildRewardStatements(
  db: D1Db,
  garage: Row,
  pkg: PackageDef,
  attemptNow: number,
  saleId: string,
  newEndsAt: number
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  const garageId = String(garage.id);
  const referredAt = Number(garage.referredAt ?? 0);
  const referrerGarageId = typeof garage.referredByGarageId === 'string' && garage.referredByGarageId ? garage.referredByGarageId : null;
  if (referrerGarageId && referredAt > 0) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(days), 0) AS total FROM package_sales WHERE garageId = ? AND createdAt >= ? AND priceEgp > 0',
      garageId, referredAt
    );
    const purchasedDays = Number(sumRow?.total ?? 0) + (attemptNow >= referredAt && pkg.priceEgp > 0 ? pkg.days : 0);
    const eligible = Math.floor(purchasedDays / REFERRAL_REWARD_DAYS_PER);
    const due = eligible - Number(garage.referralRewardDaysGranted ?? 0);
    if (due > 0) {
      const referrer = referrerGarageId === garageId
        ? { id: garageId, packageEndsAt: newEndsAt }
        : await firstRow(db, 'SELECT id, packageEndsAt FROM garages WHERE id = ?', referrerGarageId);
      if (referrer) {
        const referrerEndsAt = Number(referrer.packageEndsAt ?? 0);
        const baseForStacking = referrerEndsAt > attemptNow ? referrerEndsAt : attemptNow;
        const rewardEndsAt = packageExpiryFrom(baseForStacking, due);
        const rewardGuard = {
          sql: 'EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM garages WHERE id = ?)',
          params: [saleId, referrerGarageId]
        };
        const observedReferrerEndsAt = referrerGarageId === garageId
          ? newEndsAt
          : (referrer.packageEndsAt === null || referrer.packageEndsAt === undefined ? null : Number(referrer.packageEndsAt));
        const referrerCasClause = observedReferrerEndsAt === null ? 'packageEndsAt IS NULL' : 'packageEndsAt = ?';
        const referrerCasParams: unknown[] = [rewardEndsAt, attemptNow, referrerGarageId];
        if (observedReferrerEndsAt !== null) referrerCasParams.push(observedReferrerEndsAt);
        referrerCasParams.push(saleId);
        statements.push(db.prepare(
          `UPDATE garages SET packageEndsAt = ?, updatedAt = ?
           WHERE id = ? AND ${referrerCasClause} AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)`
        ).bind(...referrerCasParams));
        // Tripwire: if the referrer CAS updated 0 rows, re-inserting the claimed
        // sale id forces a UNIQUE-error rollback so activation retries instead.
        statements.push(db.prepare(
          `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
           SELECT ?, ?, NULL, ?, ?, ?, ?, ?
           WHERE changes() = 0 AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)`
        ).bind(saleId, garageId, pkg.id, pkg.name, pkg.days, pkg.priceEgp, attemptNow, saleId));
        statements.push(insertActivityLogStmt(db, {
          id: `log_reward_${garageId}_${attemptNow}_ref`,
          garageId,
          actionType: 'referral_reward_granted',
          actorUid: 'server',
          actorRole: 'admin',
          timestamp: attemptNow,
          payload: { referrerGarageId, days: due, purchasedDays }
        }, rewardGuard));
        statements.push(db.prepare(
          'UPDATE garages SET referralRewardDaysGranted = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM garages WHERE id = ?)'
        ).bind(eligible, garageId, saleId, referrerGarageId));
      }
    }
  }

  const createdByDelegateId = typeof garage.createdByDelegateId === 'string' && garage.createdByDelegateId ? garage.createdByDelegateId : null;
  if (createdByDelegateId) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales WHERE garageId = ?',
      garageId
    );
    const spentEgp = Number(sumRow?.total ?? 0) + pkg.priceEgp;
    const dueCount = Math.floor(spentEgp / DELEGATE_BONUS_STEP_EGP);
    const bonusDue = dueCount - Number(garage.delegateBonusCount ?? 0);
    if (bonusDue > 0) {
      const amount = bonusDue * DELEGATE_BONUS_EGP;
      const logId = `log_reward_${garageId}_${attemptNow}_bon`;
      statements.push(db.prepare(
        'UPDATE delegates SET totalCommissionEarned = MAX(COALESCE(totalCommissionEarned, 0), COALESCE(totalRechargedAmount, 0)) + ?, totalRechargedAmount = COALESCE(totalRechargedAmount, 0) + ?, updatedAt = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)'
      ).bind(amount, amount, attemptNow, createdByDelegateId, saleId));
      statements.push(insertActivityLogStmt(db, {
        id: logId,
        garageId,
        actionType: 'delegate_bonus_granted',
        actorUid: 'server',
        actorRole: 'admin',
        timestamp: attemptNow,
        payload: { delegateId: createdByDelegateId, amount, spentEgp }
      }, { sql: 'changes() = 1', params: [] }));
      statements.push(db.prepare(
        'UPDATE garages SET delegateBonusCount = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM activity_logs WHERE id = ?)'
      ).bind(dueCount, garageId, saleId, logId));
    }
  }
  return statements;
}
