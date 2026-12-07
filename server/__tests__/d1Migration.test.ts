/**
 * Phase 4 PR 9 — the migration mapping core, rehearsed end-to-end locally:
 * a seeded Firestore-like store is dumped (the export shape), converted to
 * rows, imported into a real-schema D1 (createTestD1 applies migration 0001),
 * and reconciled — counts, SUM(credits), carsInside vs inside vehicles,
 * idempotency — with zero mismatches. Also pins the mapping edge cases:
 * ISO-string/Date timestamps, extraJson leftovers, renames, PIN hash
 * byte-fidelity, and the no-D1-table legacy collections.
 */
import { describe, expect, it } from 'vitest';
import { MockFirestore } from '../../server/workerTestFirestore';
import { createTestD1, type D1TestDatabase } from '../../server/db/testD1';
import {
  COLLECTION_MAPS,
  IMPORT_ORDER,
  type FsCollectionSource,
  aggregateMappingGaps,
  buildImportBatches,
  compareStats,
  computeD1Stats,
  computeFirestoreStats,
  docToRow,
  renderBatchSql,
  renderReconcileTable,
  reconcileHasMismatch,
  rowInsertStatement,
  roleForSessionCollection,
  withFirestoreRetries,
  type DumpEntry,
  type MappingGap,
  type Row
} from '../../scripts/lib/d1Migration';
import { ADMIN_SUMMARY_DOC_SPEC, rowToDoc } from '../../server/db/docShape';

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-01T10:00:00.000Z');

function seedMigrationStore(): MockFirestore {
  const db = new MockFirestore();
  db.seed('garages/g1', {
    name: 'Garage One',
    nameKey: 'garage one',
    phone: '01000000001',
    billingModel: 'prepaid_credits',
    status: 'approved',
    hourlyRate: 10,
    overnightRate: 50,
    credits: 500,
    carsInside: 2,
    carsInsideCount: 10,
    todayCount: 5,
    todayRevenue: 120.5,
    totalRevenue: 900,
    totalAdminRevenue: 300,
    totalVehiclesOut: 8,
    hasMonthlySubscribers: true,
    isTrial: true,
    dailyCapacity: 40,
    activeSessionIds: ['gsess1'],
    balanceExpiry: T0,
    lastCommissionGrantAt: T0,
    createdAt: T0,
    updatedAt: new Date(T0.getTime() + DAY),
    legacyBadgeColor: '#ff0000'
  });
  db.seed('garages/g1/vehicles/v1', {
    plateNumber: 'ABC123',
    status: 'inside',
    isSubscriber: false,
    entryTime: T0,
    totalCost: 0,
    creditDebit: { debited: 2, kind: 'prepaid' }
  });
  db.seed('garages/g1/vehicles/v2', { plateNumber: 'XYZ789', status: 'inside', entryTime: T0, isSubscriber: true });
  db.seed('garages/g1/vehicles/v3', {
    plateNumber: 'OUT001', status: 'outside', entryTime: T0, exitTime: new Date(T0.getTime() + 3_600_000),
    totalCost: 25.5, isSubscriber: false
  });
  db.seed('garages/g1/subscribers/sub1', {
    plateNumber: 'SUB1', startDate: '2026-01-01', endDate: '2026-12-31', status: 'active',
    createdAt: T0, legacyNote: 'handwritten'
  });
  db.seed('garages/g1/daily_counts/2026-12-01', { count: 3 });
  db.seed('garages/g1/daily_stats/2026-12-01', {
    count: 5, limit: 40, revenue: 120.5, report: { byHour: [{ hour: 10, count: 2 }] },
    reportAggregateVersion: 2, createdAt: T0
  });
  db.seed('garages/g1/events/e1', {
    schemaVersion: 1,
    eventId: 'e1',
    aggregateType: 'vehicle',
    aggregateId: 'v1',
    eventType: 'vehicle_entry',
    occurredAt: T0.toISOString(),
    recordedAt: T0.toISOString(),
    actorUid: 'garage-uid',
    actorRole: 'garage',
    idempotencyKey: 'event-key-1',
    payload: { plate: 'ABC123', amount: 2 }
  });
  db.seed('garages/g1/maintained_summary/current', {
    schemaVersion: 2, garageId: 'g1', name: 'Garage One', balanceExpiry: T0, isTrial: true,
    dailyCapacity: 40, hourlyRate: 10, dateId: '2026-12-01', stale: false, carsInside: 2,
    todayEntries: 5, todayExits: 3, todayRevenue: 120.5, updatedAt: T0
  });
  db.seed('delegates/d1', {
    name: 'مندوب الشحن', phone: '01000000002', totalCommissionEarned: 100, totalRechargedAmount: 600,
    lastSettledAt: T0, createdAt: T0, activeSessionIds: []
  });
  db.seed('activity_logs/log1', {
    garageId: 'g1', actionType: 'check_in', staffId: 'garage-uid', staffName: 'علي',
    plateNumber: 'ABC123', amount: 0, timestamp: T0, expireAt: new Date(T0.getTime() + 90 * DAY),
    details: { plateRaw: 'abc123' }
  });
  db.seed('credit_ledger/led1', {
    garageId: 'g1', garageName: 'Garage One', kind: 'admin_entered_grant', amount: 500,
    balanceBefore: 0, balanceAfter: 500, actorUid: 'admin-uid', actorRole: 'admin',
    reason: 'دفعة مسبقة', occurredAt: T0.toISOString(), idempotencyKey: 'grant-key-1',
    source: 'admin_grant', paymentConfirmed: true, paymentAmountEgp: 500, createdAt: T0
  });
  db.seed('recharge_requests/rr1', { garageId: 'g1', createdAt: T0, note: 'legacy note' });
  db.seed('payment_reference_markers/pm1', { garageId: 'g1', createdAt: T0, marker: 'REF-1' });
  db.seed('private_pins/pin1', {
    pin: 'SCRYPT_HASH_BYTES', pinLookupHash: 'lookup-1', entityType: 'garages', entityId: 'g1',
    updatedAt: T0, legacyField: 1
  });
  db.seed('pin_reservations/lookup-1', { entityType: 'garages', entityId: 'g1', updatedAt: T0 });
  db.seed('retired_pins/lookup-0', {
    lookupHash: 'lookup-0', lastEntityId: 'g0', lastEntityType: 'garages',
    retiredAt: T0, updatedAt: T0
  });
  db.seed('idempotency_records/id-scoped-1', {
    result: { ok: true, credits: 500 },
    endpoint: '/api/garages/g1/credit-grants',
    actorUid: 'admin-uid',
    requestFingerprint: 'fp-1',
    createdAt: T0,
    expiresAt: new Date(T0.getTime() + DAY)
  });
  db.seed('rate_limits/rl-hash', { count: 1, resetAt: T0, expiresAt: T0 });
  db.seed('garage_deletion_jobs/g0', {
    garageId: 'g0', garageName: 'Garage Zero', auditLogId: 'log9', status: 'completed',
    phase: 'complete', executionMode: 'client_steps', cleanupCollectionIndex: 12,
    processedRecords: 42, errorCode: null, startedAt: T0, startedBy: 'admin-uid',
    leaseToken: null, leaseExpiresAt: null, createdAt: T0, updatedAt: T0,
    completedAt: T0, completedBy: 'admin-uid'
  });
  db.seed('admin_summary/global', {
    schemaVersion: 3, summaryScope: 'global', totalGarages: 1, totalRevenue: 900,
    totalAdminRevenue: 300, updatedAt: T0
  });
  db.seed('admin_settings/auth_pin', {
    isActive: true, pin: null, pinLookupHash: 'admin-lookup', currentSessionId: 'sess1',
    activeSessionIds: ['sess1'], createdAt: T0, updatedAt: T0
  });
  db.seed('admins/admin-uid', { createdAt: T0 });
  db.seed('settlements/set1', {
    settlementId: 'set1', delegateId: 'd1', cutoffTime: T0, previousCycleTotal: 100,
    settledByUid: 'admin-uid', settledAt: T0, idempotencyKey: 'settle-key-1', createdAt: T0
  });
  db.seed('session_index/idx-1', {
    uid: 'admin-uid', sessionHash: 'hash-1', role: 'admin', entityCollection: 'admin_settings',
    entityId: 'auth_pin', garageId: null, displayName: null, isActive: true,
    lastActive: T0, updatedAt: T0
  });
  db.seed('admin_sessions/admin-uid/sessions/sess1', {
    uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', garageId: '', sessionId: 'sess1',
    isActive: true, lastActive: T0, createdAt: T0
  });
  db.seed('delegate_sessions/del-uid/sessions/dsess1', {
    uid: 'del-uid', role: 'delegate', entityId: 'd1', garageId: '', sessionId: 'dsess1',
    isActive: true, lastActive: T0, createdAt: T0
  });
  db.seed('garage_sessions/garage-uid/sessions/gsess1', {
    uid: 'garage-uid', role: 'garage', entityId: 'g1', garageId: 'g1', sessionId: 'gsess1',
    isActive: true, lastActive: T0, createdAt: T0, sessionTokenExpiresAt: new Date(T0.getTime() + DAY)
  });
  return db;
}

/** The production translator has collectionGroup — mirror it over the mock. */
function statsSource(mock: MockFirestore): FsCollectionSource {
  return {
    collection: (path: string) => mock.collection(path),
    collectionGroup: (name: string) => ({
      get: async () => {
        const docs: Array<{ id: string; data(): Row | undefined; ref: { path: string } }> = [];
        for (const [path, data] of mock.records) {
          const segments = path.split('/');
          if (segments.length === 4 && segments[2] === name) {
            docs.push({ id: segments[3], data: () => structuredClone(data) as Row, ref: { path } });
          }
        }
        return { docs };
      }
    })
  };
}

/** Minimal export: walk the mock store's records into the dump shape. */
function walkDumpEntries(mock: MockFirestore): Map<string, DumpEntry[]> {
  const entries = new Map<string, DumpEntry[]>();
  const push = (dumpName: string, entry: DumpEntry) => {
    const list = entries.get(dumpName) ?? [];
    list.push(entry);
    entries.set(dumpName, list);
  };
  for (const [path, data] of mock.records) {
    const segments = path.split('/');
    if (segments.length === 2) {
      push(segments[0], { id: segments[1], path, data: structuredClone(data) as Row });
    } else if (segments.length === 4 && segments[0] === 'garages') {
      push(`garages.${segments[2]}`, {
        id: segments[3], parent: segments[1], path, data: structuredClone(data) as Row
      });
    } else if (segments.length === 4 && segments[2] === 'sessions') {
      push('sessions', {
        id: segments[3], parent: segments[1], path,
        role: roleForSessionCollection(segments[0]), data: structuredClone(data) as Row
      });
    }
  }
  return entries;
}

async function importEntries(db: D1TestDatabase, entries: Map<string, DumpEntry[]>): Promise<Row[]> {
  const perTable = new Map<string, string[]>();
  const dropped: Row[] = [];
  for (const [dumpName, list] of entries) {
    const map = COLLECTION_MAPS[dumpName];
    if (!map || map.skipImport) continue;
    const statements = perTable.get(dumpName) ?? [];
    for (const entry of list) {
      const { row, droppedFields } = docToRow(map, entry);
      if (droppedFields.length > 0) dropped.push({ dumpName, id: entry.id, droppedFields });
      statements.push(rowInsertStatement(map, row));
    }
    perTable.set(dumpName, statements);
  }
  for (const batch of buildImportBatches(perTable)) {
    await db.exec(renderBatchSql(batch));
  }
  return dropped;
}

describe('Phase 4 PR 9 — migration mapping core', () => {
  it('maps the tricky documents exactly: renames, json columns, leftovers, epoch ms, roles', () => {
    const map = COLLECTION_MAPS['garages'];
    const garage = docToRow(map, {
      id: 'g1',
      data: {
        name: 'G1', credits: 500, isTrial: true, balanceExpiry: T0.toISOString(),
        activeSessionIds: ['a', 'b'], legacyBadgeColor: '#ff0000'
      }
    });
    expect(garage.row.balanceExpiry).toBe(T0.getTime());
    expect(garage.row.activeSessionIdsJson).toBe('["a","b"]');
    expect(JSON.parse(String(garage.row.extraJson))).toEqual({ legacyBadgeColor: '#ff0000' });

    const stats = docToRow(COLLECTION_MAPS['garages.daily_stats'], {
      id: '2026-12-01', parent: 'g1',
      data: { count: 5, limit: 40, revenue: 120.5, report: { byHour: [] }, createdAt: T0 }
    });
    expect(stats.row.limitValue).toBe(40);
    expect(JSON.parse(String(stats.row.reportJson))).toEqual({ byHour: [] });

    const session = docToRow(COLLECTION_MAPS['sessions'], {
      id: 'sess1', parent: 'admin-uid', role: 'admin',
      data: { uid: 'admin-uid', role: 'admin', garageId: '', sessionId: 'sess1', isActive: true, lastActive: T0 }
    });
    expect(session.row.role).toBe('admin');
    expect(session.row.uid).toBe('admin-uid');
    expect(session.row.garageId).toBeNull();
    expect(session.row.updatedAt).toBe(T0.getTime());

    const job = docToRow(COLLECTION_MAPS['garage_deletion_jobs'], {
      id: 'g0',
      data: { garageId: 'g0', status: 'completed', processedRecords: 42, completedAt: T0, completedBy: 'admin-uid' }
    });
    expect(JSON.parse(String(job.row.extraJson))).toEqual({ completedAt: T0.getTime(), completedBy: 'admin-uid' });

    const idem = docToRow(COLLECTION_MAPS['idempotency_records'], {
      id: 'scoped', data: { result: { ok: true }, endpoint: '/x', createdAt: T0, expiresAt: T0 }
    });
    expect(JSON.parse(String(idem.row.resultJson))).toEqual({ ok: true });
    expect(idem.row.expiresAt).toBe(T0.getTime());

    const event = docToRow(COLLECTION_MAPS['garages.events'], {
      id: 'e1', parent: 'g1', path: 'garages/g1/events/e1',
      data: { eventId: 'e1', eventType: 'vehicle_entry', occurredAt: T0.toISOString(), recordedAt: T0.toISOString(), payload: { plate: 'ABC' } }
    });
    expect(event.row.parentPath).toBe('garages/g1/events/e1');
    expect(event.row.occurredAt).toBe(T0.toISOString());
    expect(event.row.createdAt).toBe(T0.getTime());
    expect(JSON.parse(String(event.row.payloadJson))).toEqual({ plate: 'ABC' });
  });

  it('maps admin_summary.stale as a boolean and decodes it back (runtime parity found by the production dump)', () => {
    const map = COLLECTION_MAPS['admin_summary'];
    const row = docToRow(map, {
      id: 'global',
      data: { schemaVersion: 3, summaryScope: 'admin', stale: true, totalGarages: 4, totalRevenue: 120.5, updatedAt: T0 }
    }).row;
    expect(row.stale).toBe(1);
    const decoded = rowToDoc({ ...row, id: 'global' } as unknown as Row, ADMIN_SUMMARY_DOC_SPEC);
    expect(decoded.stale).toBe(true);

    const fresh = docToRow(map, { id: 'global', data: { stale: false, updatedAt: T0 } }).row;
    expect(fresh.stale).toBe(0);
    expect(rowToDoc({ ...fresh, id: 'global' } as unknown as Row, ADMIN_SUMMARY_DOC_SPEC).stale).toBe(false);
  });

  it('collects every mapping gap in one pass instead of stopping at the first, and still throws without a collector', () => {
    const map = COLLECTION_MAPS['admin_summary'];
    const gaps: MappingGap[] = [];
    docToRow(map, { id: 'global', data: { stale: true, updatedAt: T0 } }, (gap) => gaps.push(gap));
    expect(gaps).toEqual([]);

    const untyped = { id: 'x', data: { stale: true, isTrial: false, updatedAt: T0 } } as DumpEntry;
    const collected: MappingGap[] = [];
    const other = COLLECTION_MAPS['garages.maintained_summary'];
    docToRow({ ...other, spec: { ...other.spec, booleans: ['isTrial'] } } as typeof other, untyped, (gap) => collected.push(gap));
    docToRow({ ...other, spec: { ...other.spec, booleans: ['isTrial'] } } as typeof other, { id: 'y', data: { stale: { nested: true }, updatedAt: T0 } }, (gap) => collected.push(gap));
    const unique = aggregateMappingGaps(collected);
    expect(unique).toHaveLength(2);
    expect(unique[0]).toMatchObject({ collection: 'garages.maintained_summary', docId: 'x', column: 'stale', kind: 'boolean' });
    expect(unique[1]).toMatchObject({ collection: 'garages.maintained_summary', docId: 'y', column: 'stale', kind: 'object' });

    const gapMap = { ...other, spec: { ...other.spec, booleans: ['isTrial'] } } as typeof other;
    expect(() => docToRow(gapMap, untyped)).toThrow(/MIGRATION_MAPPING_GAP/);
  });

  it('derives sessions.role from the storage path even when the doc data omits it (production batch 0078)', () => {
    const row = docToRow(COLLECTION_MAPS['sessions'], {
      id: 'sess9', parent: 'garage-uid', role: 'garage',
      data: { uid: 'garage-uid', isActive: true, lastActive: T0 }
    }).row;
    expect(row.role).toBe('garage');

    const otherRole = docToRow(COLLECTION_MAPS['sessions'], {
      id: 'sess10', parent: 'del-uid', role: 'delegate',
      data: { uid: 'del-uid', role: 'garage', isActive: true, lastActive: T0 }
    }).row;
    expect(otherRole.role).toBe('delegate');
  });

  it('rehearses export → import → reconcile with zero mismatches on the real schema', async () => {
    const mock = seedMigrationStore();
    const entries = walkDumpEntries(mock);
    expect(entries.get('garages.daily_counts')).toHaveLength(1);

    const db = await createTestD1();
    const dropped = await importEntries(db, entries);
    expect(dropped).toEqual([]);

    const fsStats = await computeFirestoreStats(statsSource(mock));
    const d1Stats = await computeD1Stats(async (sql) => {
      const result = await db.prepare(sql).all();
      return (result.results || []) as Array<Record<string, unknown>>;
    });

    const rows = compareStats(fsStats, d1Stats);
    expect(renderReconcileTable(rows)).toContain('SUM(credits) across garages');
    const mismatches = rows.filter((row) => !row.ok);
    expect(mismatches).toEqual([]);

    expect(d1Stats.tableCounts['garages']).toBe(1);
    expect(d1Stats.tableCounts['garages.vehicles']).toBe(3);
    expect(d1Stats.tableCounts['sessions']).toBe(3);
    expect(d1Stats.tableCounts['garages.daily_counts']).toBeUndefined();
    expect(d1Stats.totalCredits).toBe(500);
    expect(d1Stats.garageVehiclesInside['g1']).toBe(2);
    expect(d1Stats.garageCarsInside['g1']).toBe(2);
    expect(d1Stats.idempotencyCount).toBe(1);
  });

  it('keeps PIN hashes, money, and ids byte-for-byte after the round trip', async () => {
    const mock = seedMigrationStore();
    const db = await createTestD1();
    await importEntries(db, walkDumpEntries(mock));

    const pinRow = (await db.prepare("SELECT pin, pinLookupHash, entityType, entityId FROM private_pins WHERE id = 'pin1'").all()).results?.[0] as any;
    expect(pinRow.pin).toBe('SCRYPT_HASH_BYTES');
    expect(pinRow.pinLookupHash).toBe('lookup-1');

    const garageRow = (await db.prepare('SELECT id, credits, todayRevenue, totalAdminRevenue FROM garages WHERE id = ?').bind('g1').all()).results?.[0] as any;
    expect(garageRow.credits).toBe(500);
    expect(garageRow.todayRevenue).toBe(120.5);
    expect(garageRow.totalAdminRevenue).toBe(300);

    const vehicleRow = (await db.prepare("SELECT id, plateNumber, entryTime, creditDebitJson FROM vehicles WHERE garageId = 'g1' AND id = 'v1'").all()).results?.[0] as any;
    expect(vehicleRow.id).toBe('v1');
    expect(vehicleRow.plateNumber).toBe('ABC123');
    expect(vehicleRow.entryTime).toBe(T0.getTime());
    expect(JSON.parse(String(vehicleRow.creditDebitJson))).toEqual({ debited: 2, kind: 'prepaid' });

    const subscriberRow = (await db.prepare("SELECT extraJson FROM subscribers WHERE garageId = 'g1' AND id = 'sub1'").all()).results?.[0] as any;
    expect(JSON.parse(String(subscriberRow.extraJson))).toEqual({ legacyNote: 'handwritten' });
  });

  it('flags a drifted database as MISMATCH (the exit-non-zero path)', async () => {
    const mock = seedMigrationStore();
    const db = await createTestD1();
    await importEntries(db, walkDumpEntries(mock));
    await db.prepare('UPDATE garages SET credits = credits - 100 WHERE id = ?').bind('g1').run();

    const fsStats = await computeFirestoreStats(statsSource(mock));
    const d1Stats = await computeD1Stats(async (sql) => {
      const result = await db.prepare(sql).all();
      return (result.results || []) as Array<Record<string, unknown>>;
    });
    const rows = compareStats(fsStats, d1Stats);
    expect(reconcileHasMismatch(rows)).toBe(true);
    expect(rows.find((row) => row.label === 'SUM(credits) across garages')?.ok).toBe(false);
  });

  it('imports in the declared deterministic order with nothing unmapped', () => {
    for (const dumpName of IMPORT_ORDER) {
      const map = COLLECTION_MAPS[dumpName];
      expect(map, dumpName).toBeTruthy();
      expect(map.skipImport ?? false).toBe(false);
    }
  });

  it('withFirestoreRetries retries a 429 burst and then succeeds', async () => {
    let attempts = 0;
    const flaky = {
      collection: (_path: string) => ({
        get: async () => {
          attempts += 1;
          if (attempts < 3) throw new Error('FIRESTORE_QUERY_FAILED:429');
          return { docs: [] };
        }
      })
    };
    const result = await withFirestoreRetries(flaky, [1, 1, 1]).collection('garages').get();
    expect(result.docs).toEqual([]);
    expect(attempts).toBe(3);
  });

  it('withFirestoreRetries fails fast on a permanent error', async () => {
    let attempts = 0;
    const broken = {
      collection: (_path: string) => ({
        get: async () => {
          attempts += 1;
          throw new Error('FIRESTORE_QUERY_FAILED:400');
        }
      })
    };
    await expect(withFirestoreRetries(broken, [1, 1, 1]).collection('garages').get()).rejects.toThrow('FIRESTORE_QUERY_FAILED:400');
    expect(attempts).toBe(1);
  });

  it('withFirestoreRetries exhausts the ladder on a sustained 429 and throws the last error', async () => {
    let attempts = 0;
    const stuck = {
      collection: (_path: string) => ({
        get: async () => {
          attempts += 1;
          throw new Error('FIRESTORE_QUERY_FAILED:429');
        }
      })
    };
    await expect(withFirestoreRetries(stuck, [1, 1]).collection('garages').get()).rejects.toThrow('FIRESTORE_QUERY_FAILED:429');
    expect(attempts).toBe(3);
  });
});
