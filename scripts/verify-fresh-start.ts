/**
 * Phase 5 PR 10 — fresh-start count verification.
 *
 * Fresh-start mode (migration-cutover.yml `fresh_start` checkbox) wipes every
 * D1 table and carries over ONLY the collections named in the export manifest
 * (`filteredTo`). This reads the manifest the export just wrote, counts the
 * rows each carried-over table actually holds in D1, and fails on any
 * mismatch. Counts only are printed — never row contents (private_pins holds
 * PIN hashes and this repository is public).
 *
 * Run (from the repo root, after export + import):
 *   npx tsx scripts/verify-fresh-start.ts
 * Local rehearsal (wrangler local D1):
 *   MIGRATION_D1_LOCAL=1 npx tsx scripts/verify-fresh-start.ts
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { COLLECTION_MAPS } from './lib/d1Migration';

const DUMP_DIR = join(process.cwd(), 'migration-dump');
const D1_DATABASE_NAME = 'rq';

interface Manifest {
  counts?: Record<string, number>;
  filteredTo?: string[];
}

interface WranglerJsonResult {
  results?: Array<Record<string, unknown>>;
  success?: boolean;
}

function d1Query(sql: string): Array<Record<string, unknown>> {
  const args = ['wrangler', 'd1', 'execute', D1_DATABASE_NAME];
  args.push(process.env.MIGRATION_D1_LOCAL === '1' ? '--local' : '--remote');
  args.push('--json', '--command', sql, '--yes');
  const result = spawnSync('npx', args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`MIGRATION_VERIFY_QUERY_FAILED: ${sql}\n${result.stderr || result.stdout}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`MIGRATION_VERIFY_QUERY_UNPARSEABLE: ${sql}\n${result.stdout.slice(0, 400)}`);
  }
  const rows = Array.isArray(parsed)
    ? (parsed as WranglerJsonResult[]).flatMap((entry) => entry.results ?? [])
    : ((parsed as WranglerJsonResult).results ?? []);
  return rows as Array<Record<string, unknown>>;
}

async function main(): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(DUMP_DIR, 'manifest.json'), 'utf8')) as Manifest;
  const filteredTo = manifest.filteredTo;
  if (!filteredTo || filteredTo.length === 0) {
    throw new Error('MIGRATION_VERIFY_NOT_FRESH_START: manifest has no filteredTo — run the export with MIGRATION_COLLECTIONS set');
  }

  const failures: string[] = [];
  for (const dumpName of filteredTo) {
    const map = COLLECTION_MAPS[dumpName];
    if (!map) throw new Error(`MIGRATION_VERIFY_UNKNOWN_COLLECTION: ${dumpName}`);
    const expected = manifest.counts?.[dumpName] ?? 0;
    const rows = await d1Query(`SELECT COUNT(*) AS n FROM ${map.table}`);
    const actual = Number(rows[0]?.n ?? 0);
    const ok = actual === expected;
    if (!ok) failures.push(`${map.table}: expected ${expected}, found ${actual}`);
    console.log(`[fresh-start] ${map.table}: ${ok ? 'OK' : 'MISMATCH'} (${actual} row(s) in D1 vs ${expected} exported)`);
  }

  if (failures.length > 0) {
    throw new Error(`MIGRATION_VERIFY_MISMATCH: ${failures.join('; ')}`);
  }
  console.log('[fresh-start] all carried-over collections verified — everything else stays empty.');
}

main().catch((error) => {
  console.error('[fresh-start] FAILED:', error);
  process.exit(1);
});
