/**
 * Phase 4 PR 9 — one-shot reconciliation.
 *
 * Compares production Firestore against D1 after the import:
 *   * per-collection document counts,
 *   * SUM(credits) overall and per garage,
 *   * carsInside counter per garage vs actual inside-vehicle counts,
 *   * idempotency-key record counts.
 * Prints an aligned table and EXITS NON-ZERO on any mismatch — the cutover
 * (Phase 5 PR 10) must not happen until this exits 0. Read-only on both
 * stores; nothing is deleted from Firestore.
 *
 * Run (from the repo root):
 *   FIREBASE_SERVICE_ACCOUNT_JSON="$(cat service-account.json)" npx tsx scripts/reconcile.ts
 * Local rehearsal (wrangler local D1):
 *   MIGRATION_D1_LOCAL=1 FIREBASE_SERVICE_ACCOUNT_JSON=... npx tsx scripts/reconcile.ts
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { initializeFirebaseAdmin, adminDb } from '../server/firebaseWorkerAdmin';
import {
  compareStats,
  computeD1Stats,
  computeFirestoreStats,
  describeReconcileMismatches,
  renderReconcileTable,
  reconcileHasMismatch,
  withFirestoreRetries,
  type FsCollectionSource
} from './lib/d1Migration';

const D1_DATABASE_NAME = 'rq';

interface WranglerJsonResult {
  results?: Array<Record<string, unknown>>;
  success?: boolean;
}

function d1Query(sql: string): Promise<Array<Record<string, unknown>>> {
  const args = ['wrangler', 'd1', 'execute', D1_DATABASE_NAME];
  args.push(process.env.MIGRATION_D1_LOCAL === '1' ? '--local' : '--remote');
  args.push('--json', '--command', sql, '--yes');
  const result = spawnSync('npx', args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`MIGRATION_RECONCILE_QUERY_FAILED: ${sql}\n${result.stderr || result.stdout}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`MIGRATION_RECONCILE_QUERY_UNPARSEABLE: ${sql}\n${result.stdout.slice(0, 400)}`);
  }
  const rows = Array.isArray(parsed)
    ? (parsed as WranglerJsonResult[]).flatMap((entry) => entry.results ?? [])
    : ((parsed as WranglerJsonResult).results ?? []);
  return Promise.resolve(rows as Array<Record<string, unknown>>);
}

async function main(): Promise<void> {
  initializeFirebaseAdmin({
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID,
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT
  } as any);

  console.log('[reconcile] reading production Firestore…');
  const fsStats = await computeFirestoreStats(withFirestoreRetries(adminDb as FsCollectionSource));
  console.log('[reconcile] reading D1…');
  const d1Stats = await computeD1Stats(d1Query);

  const rows = compareStats(fsStats, d1Stats);
  const table = renderReconcileTable(rows);
  const outputPath = process.env.MIGRATION_RECONCILE_OUTPUT;
  if (outputPath) {
    writeFileSync(outputPath, `${table}\n`);
    console.log(`[reconcile] full comparison table written to ${outputPath} (not printed: CI logs on a public repo are world-readable).`);
  } else {
    console.log(table);
  }

  if (reconcileHasMismatch(rows)) {
    const masked = describeReconcileMismatches(rows);
    if (masked) console.error(`[reconcile] mismatched checks (money values masked — full table in ${outputPath ?? 'the printed table above'}):\n${masked}`);
    console.error('[reconcile] MISMATCH — do not flip DATA_BACKEND until this exits 0.');
    process.exit(1);
  }
  console.log('[reconcile] ALL CHECKS PASSED — safe to proceed to the cutover.');
}

main().catch((error) => {
  console.error('[reconcile] FAILED:', error);
  process.exit(1);
});
