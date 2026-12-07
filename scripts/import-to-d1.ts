/**
 * Phase 4 PR 9 — one-shot D1 import.
 *
 * Reads the NDJSON dump written by export-firestore.ts, converts every
 * document to a D1 row (docToRow — ids preserved, timestamps as INTEGER epoch
 * ms, PIN hashes copied byte-for-byte, never rehashed), writes
 * transaction-wrapped INSERT OR REPLACE batches under ./migration-dump/import/
 * and executes them against D1 via `wrangler d1 execute`. Idempotent: a
 * re-run replaces the same rows. Nothing is ever deleted from Firestore.
 *
 * Run (from the repo root, against the real remote database):
 *   npx tsx scripts/import-to-d1.ts
 * Local rehearsal (wrangler local D1):
 *   MIGRATION_D1_LOCAL=1 npx tsx scripts/import-to-d1.ts
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  COLLECTION_MAPS,
  aggregateMappingGaps,
  buildImportBatches,
  docToRow,
  renderBatchSql,
  rowInsertStatement,
  type DumpEntry,
  type MappingGap
} from './lib/d1Migration';

const DUMP_DIR = join(process.cwd(), 'migration-dump');
const IMPORT_DIR = join(DUMP_DIR, 'import');
const D1_DATABASE_NAME = 'rq';
const BATCH_SIZE = 100;

function executeBatch(file: string): void {
  const args = ['wrangler', 'd1', 'execute', D1_DATABASE_NAME];
  args.push(process.env.MIGRATION_D1_LOCAL === '1' ? '--local' : '--remote');
  args.push('--file', file, '--yes');
  const result = spawnSync('npx', args, { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`[import] wrangler failed for ${file}`);
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
    throw new Error(`MIGRATION_IMPORT_EXEC_FAILED: ${file}`);
  }
}

function readDumpEntries(fileName: string): Array<{ dumpName: string; entry: DumpEntry }> {
  const content = readFileSync(join(DUMP_DIR, fileName), 'utf8');
  const dumpName = fileName.replace(/\.ndjson$/, '');
  return content
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => ({ dumpName, entry: JSON.parse(line) as DumpEntry }));
}

async function main(): Promise<void> {
  mkdirSync(IMPORT_DIR, { recursive: true });
  const dumpFiles = readdirSync(DUMP_DIR).filter((name) => name.endsWith('.ndjson')).sort();
  if (dumpFiles.length === 0) throw new Error(`MIGRATION_DUMP_EMPTY: run export-firestore.ts first (${DUMP_DIR})`);

  const perTable = new Map<string, string[]>();
  const counts: Record<string, number> = {};
  const unknownDumps: string[] = [];
  const droppedWarnings: string[] = [];
  const mappingGaps: MappingGap[] = [];
  const onGap = (gap: MappingGap): void => { mappingGaps.push(gap); };

  for (const fileName of dumpFiles) {
    const records = readDumpEntries(fileName);
    for (const { dumpName, entry } of records) {
      const map = COLLECTION_MAPS[dumpName];
      if (!map) {
        unknownDumps.push(dumpName);
        continue;
      }
      if (map.skipImport) {
        continue;
      }
      const { row, droppedFields } = docToRow(map, entry, onGap);
      if (droppedFields.length > 0) {
        droppedWarnings.push(`${dumpName}/${entry.id}: ${droppedFields.join(', ')}`);
      }
      const statements = perTable.get(dumpName) ?? [];
      statements.push(rowInsertStatement(map, row));
      perTable.set(dumpName, statements);
      counts[dumpName] = (counts[dumpName] ?? 0) + 1;
    }
  }

  if (unknownDumps.length > 0) {
    throw new Error(`MIGRATION_UNKNOWN_COLLECTIONS: ${[...new Set(unknownDumps)].join(', ')}`);
  }

  const uniqueGaps = aggregateMappingGaps(mappingGaps);
  if (uniqueGaps.length > 0) {
    console.error('[import] MAPPING GAPS — dump fields with no declared kind (nothing was imported):');
    for (const gap of uniqueGaps) {
      console.error(`[import]   ${gap.collection}/${gap.docId}: column ${gap.column} holds a ${gap.kind}`);
    }
    throw new Error(`MIGRATION_MAPPING_GAP: ${uniqueGaps.length} unmapped field kind(s) — declare them in the spec and re-run`);
  }

  const batches = buildImportBatches(perTable, BATCH_SIZE);
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    const file = join(IMPORT_DIR, `${String(index + 1).padStart(4, '0')}_${batch.table}.sql`);
    writeFileSync(file, renderBatchSql(batch));
    console.log(`[import] ${file} (${batch.statements.length - 2} rows)`);
    executeBatch(file);
  }

  console.log('[import] summary:');
  for (const dumpName of [...perTable.keys()].sort()) {
    console.log(`[import]   ${COLLECTION_MAPS[dumpName].table}: ${counts[dumpName] ?? 0} rows`);
  }
  const skipped = dumpFiles
    .map((fileName) => fileName.replace(/\.ndjson$/, ''))
    .filter((dumpName) => COLLECTION_MAPS[dumpName]?.skipImport);
  if (skipped.length > 0) console.log(`[import] skipped (no D1 table): ${skipped.join(', ')}`);
  if (droppedWarnings.length > 0) {
    console.warn('[import] WARNING — fields with no D1 column (audit before cutover):');
    for (const warning of droppedWarnings) console.warn(`[import]   ${warning}`);
  }
  console.log('[import] done — run scripts/reconcile.ts next.');
}

main().catch((error) => {
  console.error('[import] FAILED:', error);
  process.exit(1);
});
