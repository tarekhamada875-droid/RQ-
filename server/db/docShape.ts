/**
 * Row → Firestore-doc shape mapper (Phase 3 PR 6).
 *
 * The read routes spread raw document data into their responses
 * (`{ id: doc.id, ...doc.data() }`), and the Firestore Worker path returns
 * Date objects that Hono serializes to ISO strings. For byte-identical
 * responses the D1 read port must reproduce that exact shape:
 *   * INTEGER epoch-ms timestamp columns come back as Date objects
 *     (serialized as ISO strings — same as Firestore timestamps).
 *   * INTEGER 0/1 boolean columns come back as real booleans.
 *   * JSON TEXT columns are parsed and SPREAD into the doc — the arbitrary
 *     fields that have no dedicated column live there (migration 0001
 *     header), and `doc.data()` exposed them as top-level fields.
 *   * `limitValue` maps back to the Firestore field name `limit` (reserved
 *     SQL word — see the daily_stats table).
 */
import type { Row } from './repos/rows';

export interface TableDocSpec {
  timestamps?: string[];
  booleans?: string[];
  /** JSON TEXT columns whose parsed contents spread into the doc as fields. */
  jsonSpread?: string[];
  /** JSON TEXT columns that stay NESTED under the given doc key (report, creditDebit). */
  jsonNested?: Record<string, string>;
  renames?: Record<string, string>;
}

export const GARAGE_DOC_SPEC: TableDocSpec = {
  timestamps: ['balanceExpiry', 'lastRateChangeDate', 'lastCreditGrantAt', 'firstPaidCreditGrantAt', 'firstQualifyingGrantAt', 'lastCommissionGrantAt', 'deletionStartedAt', 'createdAt', 'updatedAt'],
  booleans: ['hasMonthlySubscribers', 'isTrial', 'isLocked', 'isSuspended', 'isMaintenanceMode', 'isDeleting'],
  jsonSpread: ['activeSessionIdsJson', 'extraJson']
};

export const DELEGATE_DOC_SPEC: TableDocSpec = {
  timestamps: ['lastSettledAt', 'createdAt', 'updatedAt'],
  booleans: [],
  jsonSpread: ['activeSessionIdsJson', 'extraJson']
};

export const VEHICLE_DOC_SPEC: TableDocSpec = {
  timestamps: ['entryTime', 'exitTime'],
  booleans: ['isSubscriber'],
  jsonNested: { creditDebitJson: 'creditDebit' }
};

export const SUBSCRIBER_DOC_SPEC: TableDocSpec = {
  timestamps: ['createdAt', 'updatedAt'],
  booleans: [],
  jsonSpread: ['extraJson']
};

export const DAILY_STATS_DOC_SPEC: TableDocSpec = {
  timestamps: ['createdAt'],
  booleans: [],
  jsonNested: { reportJson: 'report' },
  renames: { limitValue: 'limit' }
};

export const ACTIVITY_LOG_DOC_SPEC: TableDocSpec = {
  timestamps: ['timestamp', 'expireAt', 'createdAt'],
  booleans: [],
  jsonSpread: ['payloadJson', 'extraJson']
};

export const CREDIT_LEDGER_DOC_SPEC: TableDocSpec = {
  timestamps: ['createdAt'],
  booleans: ['paymentConfirmed'],
  jsonSpread: ['extraJson']
};

export const ADMIN_SUMMARY_DOC_SPEC: TableDocSpec = {
  timestamps: ['updatedAt'],
  booleans: ['stale'],
  jsonSpread: ['extraJson']
};

export const MAINTAINED_SUMMARY_DOC_SPEC: TableDocSpec = {
  timestamps: ['balanceExpiry', 'updatedAt'],
  booleans: ['isTrial', 'stale'],
  jsonSpread: ['extraJson']
};

function decodeValue(spec: TableDocSpec, column: string, value: unknown): unknown {
  if (spec.timestamps?.includes(column)) {
    if (value === null || value === undefined) return null;
    return new Date(Number(value));
  }
  if (spec.booleans?.includes(column)) {
    if (value === null || value === undefined) return null;
    return value === 1 || value === '1';
  }
  return value ?? null;
}

export function rowToDoc(row: Row, spec: TableDocSpec): Row {
  const doc: Row = {};
  for (const [column, value] of Object.entries(row)) {
    if (spec.jsonNested && column in spec.jsonNested) {
      if (value === null || value === undefined) continue;
      try {
        doc[spec.jsonNested[column]] = JSON.parse(String(value));
      } catch {
        // Malformed JSON never crashes a read — the field is simply absent.
      }
      continue;
    }
    if (spec.jsonSpread?.includes(column)) {
      if (value === null || value === undefined) continue;
      try {
        const parsed = JSON.parse(String(value));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(doc, parsed);
        } else if (Array.isArray(parsed)) {
          doc[spec.renames?.[column] ?? column.replace(/Json$/, '')] = parsed;
        }
      } catch {
        // Malformed JSON never crashes a read — the field is simply absent.
      }
      continue;
    }
    doc[spec.renames?.[column] ?? column] = decodeValue(spec, column, value);
  }
  return doc;
}
