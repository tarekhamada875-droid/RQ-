/**
 * Phase 4 PR 9 — the Firebase → D1 migration mapping core.
 *
 * One source of truth for the one-shot migration scripts:
 *   * which Firestore collections are exported (and which have no D1 home),
 *   * how each Firestore document becomes a D1 row (docToRow) — timestamps
 *     as INTEGER epoch ms, booleans as 0/1, JSON nested/spread columns,
 *     leftovers caught by the table's extraJson (never silently dropped),
 *   * the literal INSERT SQL the import feeds to `wrangler d1 execute`,
 *   * the pure reconcile logic (fs stats vs D1 stats → table + exit code).
 *
 * The column lists mirror server/db/migrations/0001_initial.sql exactly.
 * PIN hashes are copied byte-for-byte — never recomputed (pinCrypto salt is
 * unchanged, existing PINs must keep working).
 */
import type { TableDocSpec } from '../../server/db/docShape';
import {
  ACTIVITY_LOG_DOC_SPEC,
  ADMIN_SUMMARY_DOC_SPEC,
  CREDIT_LEDGER_DOC_SPEC,
  DAILY_STATS_DOC_SPEC,
  DELEGATE_DOC_SPEC,
  GARAGE_DOC_SPEC,
  MAINTAINED_SUMMARY_DOC_SPEC,
  SUBSCRIBER_DOC_SPEC,
  VEHICLE_DOC_SPEC
} from '../../server/db/docShape';
import { encodeJson } from '../../server/db/repos/rows';

export type Row = Record<string, unknown>;

export interface DumpEntry {
  readonly id: string;
  /** Parent doc id for subcollections (garageId) and sessions (uid). */
  readonly parent?: string | null;
  /** Full Firestore path of the document (becomes events.parentPath). */
  readonly path?: string;
  /** Sessions only: 'admin' | 'delegate' | 'garage'. */
  readonly role?: string;
  readonly data: Row;
}

export interface CollectionMap {
  readonly dumpName: string;
  readonly table: string;
  /** All insertable columns except the id/parent columns. */
  readonly columns: readonly string[];
  readonly idColumn: string;
  readonly parentColumn?: string;
  /** Column filled from the dump entry's full document path (events.parentPath). */
  readonly pathColumn?: string;
  readonly spec?: TableDocSpec;
  /** D1 column → Firestore field name (limitValue → limit). */
  readonly renames?: Record<string, string>;
  /** Firestore field → JSON TEXT column (activeSessionIds → activeSessionIdsJson). */
  readonly fieldToJson?: Record<string, string>;
  /** Leftover document fields land in this JSON TEXT column. */
  readonly jsonSpreadTarget?: string;
  readonly role?: string;
  /** Firestore fields whose empty-string value imports as NULL (sessions.garageId). */
  readonly emptyStringToNull?: readonly string[];
  /** Timestamp column whose ms value is copied into createdAt (events). */
  readonly deriveCreatedAtFrom?: string;
  /** Timestamp column whose ms value is copied into updatedAt (sessions). */
  readonly deriveUpdatedAtFrom?: string;
  /** Leftover (extraJson) fields holding Date/ISO values to store as epoch ms. */
  readonly timestampFieldsToJson?: readonly string[];
  /** True when the collection has no D1 table — exported, reported, never imported. */
  readonly skipImport?: boolean;
}

export const TOP_LEVEL_COLLECTIONS = [
  'garages',
  'delegates',
  'activity_logs',
  'credit_ledger',
  'credit_requests',
  'credit_request_locks',
  'credit_referral_awards',
  'recharge_requests',
  'payment_reference_markers',
  'private_pins',
  'pin_reservations',
  'retired_pins',
  'idempotency_records',
  'rate_limits',
  'garage_deletion_jobs',
  'admin_summary',
  'admin_settings',
  'admins',
  'settlements',
  'session_index',
  'system_config',
  'delegate_garage_creation_quota_locks'
] as const;

export const GARAGE_SUBCOLLECTIONS = [
  'vehicles',
  'subscribers',
  'daily_counts',
  'daily_stats',
  'events',
  'maintained_summary',
  'dashboard_summary'
] as const;

export const SESSION_ROLE_COLLECTIONS = ['admin_sessions', 'delegate_sessions', 'garage_sessions'] as const;

export function roleForSessionCollection(collectionName: string): string {
  return collectionName.replace('_sessions', '');
}

export function dumpNameForGarageSubcollection(name: string): string {
  return `garages.${name}`;
}

const GARAGE_COLUMNS = [
  'name', 'nameKey', 'phone', 'hourlyRate', 'overnightRate', 'billingModel', 'status',
  'hasMonthlySubscribers', 'isTrial', 'dailyCapacity', 'credits', 'carsInside', 'carsInsideCount',
  'todayCount', 'todayRevenue', 'totalRevenue', 'totalAdminRevenue', 'totalVehiclesOut',
  'totalGaragesReferredCount', 'isLocked', 'lockReason', 'isSuspended', 'isMaintenanceMode',
  'maintenanceMessage', 'assignedDelegateId', 'checkInSound', 'checkOutSound', 'ownerName',
  'shimmerColor', 'createdByDelegateId', 'createdByDelegateName', 'referrerId', 'referrerName',
  'referredByGarageId', 'referredByGarageName', 'creditRateOverride', 'balanceExpiry',
  'lastTransactionDate', 'lastRateChangeDate', 'lastCreditGrantAt', 'firstPaidCreditGrantAt',
  'firstQualifyingGrantAt', 'lastCommissionGrantAt', 'deletionStartedAt', 'deletionStartedBy',
  'isDeleting', 'currentSessionId', 'activeSessionIdsJson', 'createdAt', 'updatedAt', 'extraJson'
] as const;

export const COLLECTION_MAPS: Record<string, CollectionMap> = {
  'garages': {
    dumpName: 'garages', table: 'garages', columns: GARAGE_COLUMNS, idColumn: 'id',
    spec: GARAGE_DOC_SPEC, fieldToJson: { activeSessionIds: 'activeSessionIdsJson' },
    jsonSpreadTarget: 'extraJson'
  },
  'garages.vehicles': {
    dumpName: 'garages.vehicles', table: 'vehicles', parentColumn: 'garageId',
    columns: ['plate', 'plateNumber', 'plateNumberRaw', 'type', 'status', 'isSubscriber', 'entryTime',
      'exitTime', 'totalCost', 'staffId', 'staffName', 'enteredByUid', 'enteredByEntityId',
      'enteredByRole', 'operationId', 'operationVersion', 'creditDebitJson'],
    idColumn: 'id', spec: VEHICLE_DOC_SPEC
  },
  'garages.subscribers': {
    dumpName: 'garages.subscribers', table: 'subscribers', parentColumn: 'garageId',
    columns: ['plateNumber', 'plateNumberRaw', 'startDate', 'endDate', 'status', 'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'id', spec: SUBSCRIBER_DOC_SPEC, jsonSpreadTarget: 'extraJson'
  },
  'garages.daily_counts': {
    dumpName: 'garages.daily_counts', table: '', parentColumn: 'garageId',
    columns: [], idColumn: 'id', skipImport: true
  },
  'garages.daily_stats': {
    dumpName: 'garages.daily_stats', table: 'daily_stats', parentColumn: 'garageId',
    columns: ['dateId', 'count', 'limitValue', 'revenue', 'reportAggregateVersion', 'reportJson', 'createdAt'],
    idColumn: 'dateId', spec: DAILY_STATS_DOC_SPEC
  },
  'garages.events': {
    dumpName: 'garages.events', table: 'events', parentColumn: 'garageId', pathColumn: 'parentPath',
    columns: ['parentPath', 'eventId', 'schemaVersion', 'garageId', 'aggregateType', 'aggregateId',
      'eventType', 'occurredAt', 'recordedAt', 'actorUid', 'actorRole', 'idempotencyKey',
      'correlationId', 'operationId', 'payloadJson', 'createdAt'],
    idColumn: 'id', fieldToJson: { payload: 'payloadJson' }, deriveCreatedAtFrom: 'recordedAt'
  },
  'garages.maintained_summary': {
    dumpName: 'garages.maintained_summary', table: 'maintained_summary', parentColumn: 'garageId',
    columns: ['docId', 'schemaVersion', 'garageIdValue', 'name', 'balanceExpiry', 'isTrial',
      'dailyCapacity', 'hourlyRate', 'dateId', 'stale', 'carsInside', 'todayEntries', 'todayExits',
      'todayRevenue', 'updatedAt', 'extraJson'],
    idColumn: 'docId', spec: MAINTAINED_SUMMARY_DOC_SPEC, jsonSpreadTarget: 'extraJson'
  },
  'garages.dashboard_summary': {
    dumpName: 'garages.dashboard_summary', table: '', parentColumn: 'garageId',
    columns: [], idColumn: 'id', skipImport: true
  },
  'sessions': {
    dumpName: 'sessions', table: 'sessions',
    columns: ['role', 'entityId', 'garageId', 'displayName', 'isActive', 'lastActive',
      'sessionTokenExpiresAt', 'currentSessionId', 'activeSessionIdsJson', 'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'sessionId', parentColumn: 'uid',
    spec: {
      timestamps: ['lastActive', 'sessionTokenExpiresAt', 'createdAt', 'updatedAt'],
      booleans: ['isActive'],
      jsonSpread: ['activeSessionIdsJson', 'extraJson']
    },
    fieldToJson: { activeSessionIds: 'activeSessionIdsJson' },
    jsonSpreadTarget: 'extraJson', emptyStringToNull: ['garageId'],
    deriveCreatedAtFrom: 'lastActive', deriveUpdatedAtFrom: 'lastActive'
  },
  'delegates': {
    dumpName: 'delegates', table: 'delegates',
    columns: ['name', 'phone', 'status', 'totalCommissionEarned', 'totalRechargedAmount',
      'lastSettledAt', 'currentSessionId', 'activeSessionIdsJson', 'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'id', spec: DELEGATE_DOC_SPEC,
    fieldToJson: { activeSessionIds: 'activeSessionIdsJson' }, jsonSpreadTarget: 'extraJson'
  },
  'activity_logs': {
    dumpName: 'activity_logs', table: 'activity_logs',
    columns: ['garageId', 'actionType', 'actorUid', 'actorRole', 'timestamp', 'expireAt', 'payloadJson', 'createdAt'],
    idColumn: 'id', spec: ACTIVITY_LOG_DOC_SPEC, jsonSpreadTarget: 'payloadJson'
  },
  'credit_ledger': {
    dumpName: 'credit_ledger', table: 'credit_ledger',
    columns: ['garageId', 'garageName', 'kind', 'amount', 'balanceBefore', 'balanceAfter',
      'actorUid', 'actorRole', 'reason', 'occurredAt', 'idempotencyKey', 'source',
      'paymentConfirmed', 'paymentAmountEgp', 'referredGarageId', 'extraJson', 'createdAt'],
    idColumn: 'id', spec: CREDIT_LEDGER_DOC_SPEC, jsonSpreadTarget: 'extraJson'
  },
  'credit_requests': {
    dumpName: 'credit_requests', table: 'credit_requests',
    columns: ['garageId', 'garageName', 'delegateId', 'delegateName', 'amount', 'status',
      'createdAt', 'reviewedAt', 'reviewedBy'],
    idColumn: 'id',
    spec: { timestamps: ['createdAt', 'reviewedAt'], booleans: [] }
  },
  'credit_request_locks': {
    dumpName: 'credit_request_locks', table: 'credit_request_locks',
    columns: ['requestId', 'createdAt'], idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }
  },
  'credit_referral_awards': {
    dumpName: 'credit_referral_awards', table: 'credit_referral_awards',
    columns: ['referredGarageId', 'referrerGarageId', 'ledgerEntryId', 'amount', 'status', 'createdAt', 'createdBy'],
    idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }
  },
  'recharge_requests': {
    dumpName: 'recharge_requests', table: 'recharge_requests',
    columns: ['garageId', 'extraJson', 'createdAt'], idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }, jsonSpreadTarget: 'extraJson'
  },
  'payment_reference_markers': {
    dumpName: 'payment_reference_markers', table: 'payment_reference_markers',
    columns: ['garageId', 'extraJson', 'createdAt'], idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }, jsonSpreadTarget: 'extraJson'
  },
  'private_pins': {
    dumpName: 'private_pins', table: 'private_pins',
    columns: ['pin', 'pinLookupHash', 'entityType', 'entityId', 'updatedAt', 'extraJson'],
    idColumn: 'id',
    spec: { timestamps: ['updatedAt'], booleans: [] }, jsonSpreadTarget: 'extraJson'
  },
  'pin_reservations': {
    dumpName: 'pin_reservations', table: 'pin_reservations',
    columns: ['lookupHash', 'entityType', 'entityId', 'updatedAt'], idColumn: 'id',
    spec: { timestamps: ['updatedAt'], booleans: [] }
  },
  'retired_pins': {
    dumpName: 'retired_pins', table: 'retired_pins',
    columns: ['lookupHash', 'lastEntityId', 'lastEntityType', 'retiredAt', 'updatedAt'], idColumn: 'id',
    spec: { timestamps: ['retiredAt', 'updatedAt'], booleans: [] }
  },
  'idempotency_records': {
    dumpName: 'idempotency_records', table: 'idempotency_records',
    columns: ['resultJson', 'endpoint', 'actorUid', 'requestFingerprint', 'createdAt', 'expiresAt'],
    idColumn: 'id',
    spec: { timestamps: ['createdAt', 'expiresAt'], booleans: [] },
    fieldToJson: { result: 'resultJson' }
  },
  'rate_limits': {
    dumpName: 'rate_limits', table: 'rate_limits',
    columns: ['count', 'resetAt', 'expiresAt'], idColumn: 'id',
    spec: { timestamps: ['resetAt', 'expiresAt'], booleans: [] }
  },
  'garage_deletion_jobs': {
    dumpName: 'garage_deletion_jobs', table: 'garage_deletion_jobs',
    columns: ['garageId', 'garageName', 'auditLogId', 'status', 'phase', 'executionMode',
      'cleanupCollectionIndex', 'processedRecords', 'errorCode', 'startedAt', 'startedBy',
      'leaseToken', 'leaseExpiresAt', 'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'id',
    spec: {
      timestamps: ['startedAt', 'leaseExpiresAt', 'createdAt', 'updatedAt'], booleans: [],
      jsonSpread: ['extraJson']
    },
    jsonSpreadTarget: 'extraJson', timestampFieldsToJson: ['completedAt']
  },
  'admin_summary': {
    dumpName: 'admin_summary', table: 'admin_summary',
    columns: ['schemaVersion', 'summaryScope', 'stale', 'totalGarages', 'totalRevenue',
      'totalAdminRevenue', 'updatedAt', 'extraJson'],
    idColumn: 'id', spec: ADMIN_SUMMARY_DOC_SPEC, jsonSpreadTarget: 'extraJson'
  },
  'admin_settings': {
    dumpName: 'admin_settings', table: 'admin_settings',
    columns: ['isActive', 'pin', 'pinLookupHash', 'currentSessionId', 'activeSessionIdsJson',
      'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'id',
    spec: { timestamps: ['createdAt', 'updatedAt'], booleans: ['isActive'], jsonSpread: ['activeSessionIdsJson', 'extraJson'] },
    fieldToJson: { activeSessionIds: 'activeSessionIdsJson' }, jsonSpreadTarget: 'extraJson'
  },
  'admins': {
    dumpName: 'admins', table: 'admins', columns: ['createdAt', 'extraJson'], idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }, jsonSpreadTarget: 'extraJson'
  },
  'settlements': {
    dumpName: 'settlements', table: 'settlements',
    columns: ['settlementId', 'delegateId', 'cutoffTime', 'previousCycleTotal', 'settledByUid',
      'settledAt', 'idempotencyKey', 'createdAt'],
    idColumn: 'id',
    spec: { timestamps: ['cutoffTime', 'settledAt', 'createdAt'], booleans: [] }
  },
  'session_index': {
    dumpName: 'session_index', table: 'session_index',
    columns: ['uid', 'sessionHash', 'role', 'entityCollection', 'entityId', 'garageId',
      'displayName', 'isActive', 'lastActive', 'updatedAt', 'extraJson'],
    idColumn: 'id',
    spec: { timestamps: ['lastActive', 'updatedAt'], booleans: ['isActive'], jsonSpread: ['extraJson'] },
    jsonSpreadTarget: 'extraJson'
  },
  'system_config': {
    dumpName: 'system_config', table: 'system_config',
    columns: ['adminColor', 'paymentWalletNumber', 'referralFeePerRenewal', 'delegateMonthlyCommission',
      'isMaintenanceMode', 'maintenanceMessage', 'creditRate', 'createdAt', 'updatedAt', 'extraJson'],
    idColumn: 'id',
    spec: { timestamps: ['createdAt', 'updatedAt'], booleans: ['isMaintenanceMode'], jsonSpread: ['extraJson'] },
    jsonSpreadTarget: 'extraJson'
  },
  'delegate_garage_creation_quota_locks': {
    dumpName: 'delegate_garage_creation_quota_locks', table: 'delegate_garage_creation_quota_locks',
    columns: ['delegateId', 'dateKey', 'createdAt'], idColumn: 'id',
    spec: { timestamps: ['createdAt'], booleans: [] }
  }
};

/** Tables reconciled and imported, in deterministic import order. */
export const IMPORT_ORDER: readonly string[] = [
  'garages',
  'delegates',
  'admin_summary',
  'admin_settings',
  'admins',
  'system_config',
  'settlements',
  'credit_requests',
  'credit_request_locks',
  'credit_referral_awards',
  'credit_ledger',
  'activity_logs',
  'recharge_requests',
  'payment_reference_markers',
  'private_pins',
  'pin_reservations',
  'retired_pins',
  'idempotency_records',
  'rate_limits',
  'garage_deletion_jobs',
  'session_index',
  'delegate_garage_creation_quota_locks',
  'garages.vehicles',
  'garages.subscribers',
  'garages.daily_stats',
  'garages.events',
  'garages.maintained_summary',
  'sessions'
];

export interface DocToRowResult {
  readonly row: Row;
  /** Document fields with no dedicated column when the table has no extraJson — never dropped silently. */
  readonly droppedFields: readonly string[];
}

function invertRenames(renames?: Record<string, string>): Record<string, string> {
  const inverted: Record<string, string> = {};
  for (const [column, field] of Object.entries(renames ?? {})) inverted[field] = column;
  return inverted;
}

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new Error(`MIGRATION_TIMESTAMP_UNREADABLE: ${String(value)}`);
}

function toIntBool(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return value === true || value === 1 || value === '1' ? 1 : 0;
}

function plainValue(column: string, value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    throw new Error(`MIGRATION_MAPPING_GAP: Date value in non-timestamp column ${column} — add it to the spec`);
  }
  if (typeof value === 'boolean') {
    throw new Error(`MIGRATION_MAPPING_GAP: boolean value in non-boolean column ${column} — add it to the spec`);
  }
  if (typeof value === 'object') {
    throw new Error(`MIGRATION_MAPPING_GAP: object value in non-json column ${column} — add it to the spec`);
  }
  return value as string | number | null;
}

/** JSON.stringify runs Date.toJSON before any replacer — convert deeply, first. */
function toJsonSafe(value: unknown, epochFields?: readonly string[], key = ''): unknown {
  if (value instanceof Date) return value.getTime();
  if (epochFields?.includes(key) && typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (Array.isArray(value)) return value.map((item) => toJsonSafe(item, epochFields));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Row).map(([childKey, child]) => [childKey, toJsonSafe(child, epochFields, childKey)])
    );
  }
  return value;
}

function jsonSpreadColumns(spec?: TableDocSpec): readonly string[] {
  return spec?.jsonSpread ?? [];
}

function jsonNestedColumns(spec?: TableDocSpec): readonly string[] {
  return spec?.jsonNested ? Object.keys(spec.jsonNested) : [];
}

/** One unmappable doc field: the import collects these instead of stopping at the first one. */
export interface MappingGap {
  collection: string;
  docId: string;
  column: string;
  kind: string;
}

/** Dedupe by collection+column+kind (one example docId per gap), keeping first-seen order. */
export function aggregateMappingGaps(gaps: MappingGap[]): MappingGap[] {
  const seen = new Set<string>();
  const unique: MappingGap[] = [];
  for (const gap of gaps) {
    const key = `${gap.collection}.${gap.column}:${gap.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(gap);
  }
  return unique;
}

export function docToRow(map: CollectionMap, entry: DumpEntry, onGap?: (gap: MappingGap) => void): DocToRowResult {
  const row: Row = {};
  for (const column of map.columns) row[column] = null;
  row[map.idColumn] = entry.id;
  if (map.parentColumn) row[map.parentColumn] = entry.parent ?? null;
  if (map.pathColumn) row[map.pathColumn] = entry.path ?? null;


  const inverseRenames = invertRenames({ ...(map.spec?.renames ?? {}), ...(map.renames ?? {}) });
  const jsonColumns = new Set<string>([...jsonSpreadColumns(map.spec), ...jsonNestedColumns(map.spec)]);
  for (const jsonColumn of Object.values(map.fieldToJson ?? {})) jsonColumns.add(jsonColumn);
  const nestedColumnByField: Record<string, string> = {};
  for (const [column, field] of Object.entries(map.spec?.jsonNested ?? {})) nestedColumnByField[field] = column;
  const consumedDocFields = new Set<string>(['id']);
  if (map.parentColumn) consumedDocFields.add(map.parentColumn);

  const leftover: Row = {};
  const droppedFields: string[] = [];

  for (const [field, rawValue] of Object.entries(entry.data)) {
    if (consumedDocFields.has(field)) continue;
    const column = inverseRenames[field] ?? field;
    const jsonColumn = map.fieldToJson?.[field] ?? nestedColumnByField[field];
    const value = rawValue === undefined ? null : rawValue;

    if (map.emptyStringToNull?.includes(column) && value === '') {
      row[column] = null;
      continue;
    }
    if (jsonColumn && map.columns.includes(jsonColumn)) {
      row[jsonColumn] = encodeJson(value);
      continue;
    }
    if (!map.columns.includes(column)) {
      leftover[field] = value;
      continue;
    }
    if (jsonColumns.has(column)) {
      row[column] = encodeJson(value);
      continue;
    }
    if (map.spec?.timestamps?.includes(column)) {
      row[column] = toEpochMs(value);
      continue;
    }
    if (map.spec?.booleans?.includes(column)) {
      row[column] = toIntBool(value);
      continue;
    }
    try {
      row[column] = plainValue(column, value);
    } catch (error) {
      if (!onGap) throw error;
      onGap({ collection: map.dumpName, docId: entry.id, column, kind: typeof value });
    }
  }

  // The storage path ({role}_sessions/{uid}/sessions/{id}) is the authority for a
  // session's role — production docs may omit the role field entirely (batch 0078)
  // or carry a stale one, so the collectionGroup-derived entry.role wins over both.
  const pathRole = entry.role ?? map.role;
  if (pathRole !== undefined && (map.role !== undefined || map.columns.includes('role'))) {
    row.role = pathRole;
  }

  if (map.deriveCreatedAtFrom && map.columns.includes('createdAt')) {
    row.createdAt = toEpochMs((entry.data as Row)[map.deriveCreatedAtFrom]);
  }
  if (map.deriveUpdatedAtFrom && map.columns.includes('updatedAt')) {
    row.updatedAt = toEpochMs((entry.data as Row)[map.deriveUpdatedAtFrom]);
  }

  const leftoverKeys = Object.keys(leftover);
  if (leftoverKeys.length > 0) {
    if (map.jsonSpreadTarget && map.columns.includes(map.jsonSpreadTarget)) {
      row[map.jsonSpreadTarget] = JSON.stringify(toJsonSafe(leftover, map.timestampFieldsToJson));
    } else {
      droppedFields.push(...leftoverKeys);
    }
  }

  return { row, droppedFields };
}

/** SQL literal — the import writes files for `wrangler d1 execute`, so values are inlined. */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`MIGRATION_NON_FINITE_NUMBER: ${String(value)}`);
    return String(value);
  }
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`MIGRATION_SQL_VALUE: unsupported literal ${typeof value}`);
}

export function rowInsertStatement(map: CollectionMap, row: Row): string {
  const columns = [map.idColumn, ...(map.parentColumn ? [map.parentColumn] : []), ...map.columns];
  const values = columns.map((column) => sqlLiteral(row[column]));
  return `INSERT OR REPLACE INTO ${map.table} (${columns.join(', ')}) VALUES (${values.join(', ')});`;
}

export interface ImportBatch {
  readonly table: string;
  readonly statements: readonly string[];
}

/**
 * Group per-table statements into request-sized batches of `batchSize` rows.
 * Remote D1 rejects explicit BEGIN/COMMIT in `wrangler d1 execute` files, so
 * there is no transaction wrapper — batch atomicity comes from INSERT OR
 * REPLACE idempotency (a partial batch is fully repaired by a re-run) plus the
 * mandatory reconcile step, the same pattern as the D1 repo layer (plan §7.1).
 */
export function buildImportBatches(perTable: Map<string, string[]>, batchSize = 100): ImportBatch[] {
  const batches: ImportBatch[] = [];
  for (const dumpName of IMPORT_ORDER) {
    const statements = perTable.get(dumpName);
    if (!statements || statements.length === 0) continue;
    const map = COLLECTION_MAPS[dumpName];
    for (let index = 0; index < statements.length; index += batchSize) {
      batches.push({
        table: map.table,
        statements: statements.slice(index, index + batchSize)
      });
    }
  }
  return batches;
}

export function renderBatchSql(batch: ImportBatch): string {
  return `${batch.statements.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Reconcile — pure stats + comparison (the script only wires I/O).
// ---------------------------------------------------------------------------

export interface FsDocRefInfo {
  name?: string;
  path?: string;
}

export interface FsDocLike {
  id: string;
  data(): Row | undefined;
  ref?: FsDocRefInfo;
}

export interface FsQueryResult {
  docs: FsDocLike[];
}

export interface FsCollectionSource {
  collection(path: string): { get(): Promise<FsQueryResult> };
  /** The production REST translator supports collectionGroup; test doubles may not. */
  collectionGroup?(name: string): { get(): Promise<FsQueryResult> };
}

const RETRYABLE_FIRESTORE_ERROR = /FIRESTORE_(QUERY|GET|WRITE)_FAILED:(429|5\d\d)/;
const FIRESTORE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000, 30000];

/**
 * Retry a Firestore read with exponential backoff (migration-cutover run
 * 2026-12-07 died on a FIRESTORE_QUERY_FAILED:429 one second into the
 * fresh-start export). Retries ONLY rate-limit (429) and transient server
 * (5xx) failures; everything else fails fast. Script-local: the Worker's
 * REST translator keeps its fail-fast contract.
 */
async function retryFirestoreRead<T>(op: () => Promise<T>, label: string, delays: number[]): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (attempt === delays.length || !RETRYABLE_FIRESTORE_ERROR.test(message)) throw error;
      const delay = delays[attempt];
      console.warn(`[firestore-retry] ${label}: ${message} — retry ${attempt + 1}/${delays.length} in ${delay}ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

/**
 * Wraps a Firestore source so every read survives 429/5xx bursts. Pass-through
 * for test doubles: collectionGroup stays optional-preserving.
 * `retryDelaysMs` is a test seam — production uses the backoff ladder.
 */
export function withFirestoreRetries(db: FsCollectionSource, retryDelaysMs: number[] = FIRESTORE_RETRY_DELAYS_MS): FsCollectionSource {
  return {
    collection(path: string) {
      const source = db.collection(path);
      return { get: () => retryFirestoreRead(() => source.get(), `collection(${path})`, retryDelaysMs) };
    },
    ...(db.collectionGroup
      ? {
          collectionGroup(name: string) {
            const source = db.collectionGroup!(name);
            return { get: () => retryFirestoreRead(() => source.get(), `collectionGroup(${name})`, retryDelaysMs) };
          }
        }
      : {})
  };
}

/** Snapshot ref → path relative to the Firestore documents root. */
export function relativeDocPath(doc: FsDocLike): string {
  if (doc.ref?.path) return doc.ref.path;
  const name = doc.ref?.name;
  if (name) {
    const marker = '/documents/';
    const index = name.lastIndexOf(marker);
    if (index !== -1) return name.slice(index + marker.length);
  }
  return '';
}

/**
 * Session device docs live at {role}_sessions/{uid}/sessions/{sessionId} —
 * the {uid} parent docs may not exist (Firestore allows orphaned ancestors),
 * so production enumeration MUST use collectionGroup('sessions'). Sources
 * without collectionGroup (test doubles) fall back to the role walk.
 */
export async function listSessionEntries(db: FsCollectionSource): Promise<DumpEntry[]> {
  if (db.collectionGroup) {
    const snapshot = await db.collectionGroup('sessions').get();
    const entries: DumpEntry[] = [];
    for (const doc of snapshot.docs) {
      const segments = relativeDocPath(doc).split('/');
      if (segments.length !== 4 || segments[2] !== 'sessions') continue;
      entries.push({
        id: segments[3],
        parent: segments[1],
        role: roleForSessionCollection(segments[0]),
        path: relativeDocPath(doc),
        data: (doc.data() || {}) as Row
      });
    }
    return entries;
  }
  const entries: DumpEntry[] = [];
  for (const roleCollection of SESSION_ROLE_COLLECTIONS) {
    const roleDocs = await db.collection(roleCollection).get();
    for (const uidDoc of roleDocs.docs) {
      const sessions = await db.collection(`${roleCollection}/${uidDoc.id}/sessions`).get();
      for (const sessionDoc of sessions.docs) {
        entries.push({
          id: sessionDoc.id,
          parent: uidDoc.id,
          role: roleForSessionCollection(roleCollection),
          path: `${roleCollection}/${uidDoc.id}/sessions/${sessionDoc.id}`,
          data: (sessionDoc.data() || {}) as Row
        });
      }
    }
  }
  return entries;
}

export interface FsStats {
  collectionCounts: Record<string, number>;
  totalCredits: number;
  garageCredits: Record<string, number>;
  garageCarsInside: Record<string, number>;
  garageVehiclesInside: Record<string, number>;
  idempotencyCount: number;
}

export async function computeFirestoreStats(db: FsCollectionSource): Promise<FsStats> {
  const stats: FsStats = {
    collectionCounts: {},
    totalCredits: 0,
    garageCredits: {},
    garageCarsInside: {},
    garageVehiclesInside: {},
    idempotencyCount: 0
  };

  const garages = await db.collection('garages').get();
  stats.collectionCounts['garages'] = garages.docs.length;
  for (const garage of garages.docs) {
    const data = garage.data() || {};
    const credits = Number(data.credits ?? 0);
    stats.garageCredits[garage.id] = credits;
    stats.totalCredits += credits;
    stats.garageCarsInside[garage.id] = Number(data.carsInside ?? 0);
  }

  for (const name of GARAGE_SUBCOLLECTIONS) {
    let total = 0;
    for (const garage of garages.docs) {
      const snapshot = await db.collection(`garages/${garage.id}/${name}`).get();
      total += snapshot.docs.length;
      if (name === 'vehicles') {
        for (const vehicle of snapshot.docs) {
          if ((vehicle.data() || {}).status === 'inside') {
            stats.garageVehiclesInside[garage.id] = (stats.garageVehiclesInside[garage.id] ?? 0) + 1;
          }
        }
      }
    }
    stats.collectionCounts[dumpNameForGarageSubcollection(name)] = total;
  }

  for (const name of TOP_LEVEL_COLLECTIONS) {
    if (name === 'garages') continue;
    const snapshot = await db.collection(name).get();
    stats.collectionCounts[name] = snapshot.docs.length;
    if (name === 'idempotency_records') stats.idempotencyCount = snapshot.docs.length;
  }

  stats.collectionCounts['sessions'] = (await listSessionEntries(db)).length;

  return stats;
}

export interface D1Stats {
  tableCounts: Record<string, number>;
  totalCredits: number;
  garageCredits: Record<string, number>;
  garageCarsInside: Record<string, number>;
  garageVehiclesInside: Record<string, number>;
  idempotencyCount: number;
}

export async function computeD1Stats(
  query: (sql: string) => Promise<Array<Record<string, unknown>>>
): Promise<D1Stats> {
  const stats: D1Stats = {
    tableCounts: {},
    totalCredits: 0,
    garageCredits: {},
    garageCarsInside: {},
    garageVehiclesInside: {},
    idempotencyCount: 0
  };

  const garageRows = await query('SELECT id, credits, carsInside FROM garages');
  for (const row of garageRows) {
    const credits = Number(row.credits ?? 0);
    stats.garageCredits[String(row.id)] = credits;
    stats.totalCredits += credits;
    stats.garageCarsInside[String(row.id)] = Number(row.carsInside ?? 0);
  }

  const insideRows = await query(
    "SELECT garageId, COUNT(*) AS n FROM vehicles WHERE status = 'inside' GROUP BY garageId"
  );
  for (const row of insideRows) stats.garageVehiclesInside[String(row.garageId)] = Number(row.n);

  for (const dumpName of IMPORT_ORDER) {
    const map = COLLECTION_MAPS[dumpName];
    const rows = await query(`SELECT COUNT(*) AS n FROM ${map.table}`);
    stats.tableCounts[dumpName] = Number(rows[0]?.n ?? 0);
  }
  stats.idempotencyCount = stats.tableCounts['idempotency_records'] ?? 0;

  return stats;
}

export interface ReconcileRow {
  readonly label: string;
  readonly fsValue: string;
  readonly d1Value: string;
  readonly ok: boolean;
}

export function compareStats(fs: FsStats, d1: D1Stats): ReconcileRow[] {
  const rows: ReconcileRow[] = [];

  const labels = new Set<string>([...Object.keys(fs.collectionCounts)]);
  for (const dumpName of IMPORT_ORDER) labels.add(dumpName);
  for (const label of [...labels].sort()) {
    if (COLLECTION_MAPS[label]?.skipImport) {
      rows.push({ label, fsValue: String(fs.collectionCounts[label] ?? 0), d1Value: 'skipped (no D1 table)', ok: true });
      continue;
    }
    const fsCount = fs.collectionCounts[label] ?? 0;
    const d1Count = d1.tableCounts[label] ?? 0;
    rows.push({ label, fsValue: String(fsCount), d1Value: String(d1Count), ok: fsCount === d1Count });
  }

  rows.push({
    label: 'SUM(credits) across garages',
    fsValue: String(fs.totalCredits),
    d1Value: String(d1.totalCredits),
    ok: fs.totalCredits === d1.totalCredits
  });

  const garageIds = new Set<string>([...Object.keys(fs.garageCredits), ...Object.keys(d1.garageCredits)]);
  for (const garageId of [...garageIds].sort()) {
    const fsCredits = fs.garageCredits[garageId];
    const d1Credits = d1.garageCredits[garageId];
    rows.push({
      label: `garage ${garageId} credits`,
      fsValue: String(fsCredits ?? 'missing'),
      d1Value: String(d1Credits ?? 'missing'),
      ok: fsCredits !== undefined && d1Credits !== undefined && fsCredits === d1Credits
    });
    const carsInside = fs.garageCarsInside[garageId] ?? 0;
    const vehiclesInside = d1.garageVehiclesInside[garageId] ?? 0;
    rows.push({
      label: `garage ${garageId} carsInside vs inside vehicles`,
      fsValue: String(carsInside),
      d1Value: String(vehiclesInside),
      ok: carsInside === vehiclesInside
    });
  }

  rows.push({
    label: 'idempotency_records count',
    fsValue: String(fs.idempotencyCount),
    d1Value: String(d1.idempotencyCount),
    ok: fs.idempotencyCount === d1.idempotencyCount
  });

  return rows;
}

export function renderReconcileTable(rows: readonly ReconcileRow[]): string {
  const labelWidth = Math.max('collection / check'.length, ...rows.map((row) => row.label.length));
  const fsWidth = Math.max('firestore'.length, ...rows.map((row) => row.fsValue.length));
  const d1Width = Math.max('d1'.length, ...rows.map((row) => row.d1Value.length));
  const lines = [
    `${'collection / check'.padEnd(labelWidth)}  ${'firestore'.padEnd(fsWidth)}  ${'d1'.padEnd(d1Width)}  ok`,
    '-'.repeat(labelWidth + fsWidth + d1Width + 10)
  ];
  for (const row of rows) {
    lines.push(
      `${row.label.padEnd(labelWidth)}  ${row.fsValue.padEnd(fsWidth)}  ${row.d1Value.padEnd(d1Width)}  ${row.ok ? 'OK' : 'MISMATCH'}`
    );
  }
  return lines.join('\n');
}

export function reconcileHasMismatch(rows: readonly ReconcileRow[]): boolean {
  return rows.some((row) => !row.ok);
}

/**
 * One line per mismatched check for CI logs, which are world-readable on this
 * public repo: counts are printed as-is, money sums (per-garage/total credits)
 * are masked. The full unmasked table stays in the runner-local report file.
 */
export function describeReconcileMismatches(rows: readonly ReconcileRow[]): string {
  return rows
    .filter((row) => !row.ok)
    .map((row) => {
      const money = row.label.includes('credits');
      return `${row.label}: firestore=${money ? '***' : row.fsValue} d1=${money ? '***' : row.d1Value}`;
    })
    .join('\n');
}
