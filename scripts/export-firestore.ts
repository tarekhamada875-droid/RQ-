/**
 * Phase 4 PR 9 — one-shot Firestore export.
 *
 * Dumps every production collection to NDJSON under ./migration-dump/ using
 * the production REST translator (server/firebaseWorkerAdmin.ts) — the same
 * query surface the Worker itself uses. READ-ONLY: nothing in Firestore is
 * modified or deleted. Sessions are enumerated via collectionGroup('sessions')
 * because the {uid} parent docs may not exist (orphaned Firestore ancestors).
 * Timestamps serialize as ISO strings and are converted to epoch ms on import.
 *
 * Run (from the repo root):
 *   FIREBASE_SERVICE_ACCOUNT_JSON="$(cat service-account.json)" npx tsx scripts/export-firestore.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeFirebaseAdmin, adminDb } from '../server/firebaseWorkerAdmin';
import {
  COLLECTION_MAPS,
  GARAGE_SUBCOLLECTIONS,
  TOP_LEVEL_COLLECTIONS,
  dumpNameForGarageSubcollection,
  listSessionEntries,
  type DumpEntry,
  type Row
} from './lib/d1Migration';

const DUMP_DIR = join(process.cwd(), 'migration-dump');

/**
 * Fresh-start mode (migration-cutover.yml `fresh_start`): MIGRATION_COLLECTIONS
 * narrows the dump to a comma-separated list of TOP-LEVEL collections only —
 * garage subcollections and the collectionGroup('sessions') enumeration are
 * skipped. Used to carry over just the PIN/settings lockboxes while everything
 * else starts empty (the pre-launch fresh start agreed with the owner).
 */
function requestedTopLevelCollections(): string[] | null {
  const raw = process.env.MIGRATION_COLLECTIONS;
  if (raw === undefined || raw.trim().length === 0) return null;
  const names = raw.split(',').map((name) => name.trim()).filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new Error('MIGRATION_COLLECTIONS_EMPTY: set a comma-separated list of top-level collection names');
  }
  const valid = new Set<string>(TOP_LEVEL_COLLECTIONS);
  const unknown = names.filter((name) => !valid.has(name));
  if (unknown.length > 0) {
    throw new Error(`MIGRATION_COLLECTIONS_UNKNOWN: ${unknown.join(', ')} — only top-level collections are filterable: ${TOP_LEVEL_COLLECTIONS.join(', ')}`);
  }
  return names;
}

function writeNdjson(fileName: string, entries: DumpEntry[]): number {
  writeFileSync(join(DUMP_DIR, fileName), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return entries.length;
}

async function dumpTopLevelCollection(name: string): Promise<number> {
  const snapshot = await adminDb.collection(name).get();
  const entries: DumpEntry[] = snapshot.docs.map((doc: any) => ({
    id: doc.id,
    path: doc.ref?.name ?? doc.ref?.path ?? name,
    data: (doc.data() || {}) as Row
  }));
  return writeNdjson(`${name}.ndjson`, entries);
}

async function dumpGarageSubcollections(): Promise<Record<string, number>> {
  const garages = await adminDb.collection('garages').get();
  const counts: Record<string, number> = {};
  for (const name of GARAGE_SUBCOLLECTIONS) {
    const fileName = `${dumpNameForGarageSubcollection(name)}.ndjson`;
    writeFileSync(join(DUMP_DIR, fileName), '');
    let total = 0;
    for (const garage of garages.docs) {
      const snapshot = await adminDb.collection(`garages/${garage.id}/${name}`).get();
      const entries: DumpEntry[] = snapshot.docs.map((doc: any) => ({
        id: doc.id,
        parent: garage.id,
        path: doc.ref?.name ?? doc.ref?.path ?? `garages/${garage.id}/${name}`,
        data: (doc.data() || {}) as Row
      }));
      total += writeNdjson(fileName, entries);
    }
    counts[dumpNameForGarageSubcollection(name)] = total;
  }
  return counts;
}

async function main(): Promise<void> {
  initializeFirebaseAdmin({
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID,
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT
  } as any);
  mkdirSync(DUMP_DIR, { recursive: true });
  mkdirSync(join(DUMP_DIR, 'import'), { recursive: true });

  const manifest: Record<string, unknown> = { exportedAt: new Date().toISOString(), counts: {} };
  const counts = manifest.counts as Record<string, number>;
  const filter = requestedTopLevelCollections();
  if (filter) manifest.filteredTo = filter;

  const topLevel = filter ? TOP_LEVEL_COLLECTIONS.filter((name) => filter.includes(name)) : [...TOP_LEVEL_COLLECTIONS];
  for (const name of topLevel) {
    counts[name] = await dumpTopLevelCollection(name);
    console.log(`[export] ${name}: ${counts[name]}`);
  }

  if (filter) {
    console.log(`[export] fresh-start filter active — skipping garage subcollections and sessions (carrying over: ${filter.join(', ')})`);
    writeFileSync(join(DUMP_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log(`[export] manifest: ${join(DUMP_DIR, 'manifest.json')}`);
    return;
  }

  const garageSubCounts = await dumpGarageSubcollections();
  Object.assign(counts, garageSubCounts);
  for (const [name, count] of Object.entries(garageSubCounts)) {
    console.log(`[export] ${name}: ${count}`);
  }

  const sessionEntries = await listSessionEntries(adminDb);
  counts['sessions'] = writeNdjson('sessions.ndjson', sessionEntries);
  console.log(`[export] sessions: ${counts['sessions']}`);

  const skipped = Object.values(COLLECTION_MAPS).filter((map) => map.skipImport).map((map) => map.dumpName);
  manifest.skippedNoD1Table = skipped;
  writeFileSync(join(DUMP_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[export] skipped (no D1 table): ${skipped.join(', ')}`);
  console.log(`[export] manifest: ${join(DUMP_DIR, 'manifest.json')}`);
}

main().catch((error) => {
  console.error('[export] FAILED:', error);
  process.exit(1);
});
