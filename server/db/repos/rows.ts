/**
 * Row decode helpers for the D1 repo layer (Phase 2 PR 5 of the
 * Firebase-to-Cloudflare migration).
 *
 * D1 returns every column as number | string | null. The storage
 * conventions (migration 0001 header) are:
 *   * timestamps  -> INTEGER epoch milliseconds
 *   * booleans    -> INTEGER 0/1
 *   * money (EGP) -> REAL (fractional)
 *   * nested maps -> JSON TEXT (`*Json` columns)
 * These helpers convert raw rows into the shapes the route layer knows
 * from Firestore documents. Conversion lives ONLY here and in the bind
 * helpers — route code keeps speaking Firestore-ish shapes.
 */
import type { D1TestDatabase } from '../testD1';

export type D1Db = D1TestDatabase;
export type { D1PreparedStatement } from '../testD1';
export type Row = Record<string, unknown>;

export interface D1Guard {
  sql: string;
  params: unknown[];
}

export function andGuards(...guards: Array<D1Guard | null | undefined>): D1Guard | undefined {
  const present = guards.filter((guard): guard is D1Guard => Boolean(guard));
  if (present.length === 0) return undefined;
  return {
    sql: present.map((guard) => `(${guard.sql})`).join(' AND '),
    params: present.flatMap((guard) => guard.params)
  };
}

export function decodeBool(row: Row, column: string, fallback = false): boolean {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  return value === 1 || value === '1';
}

export function decodeNumber(row: Row, column: string, fallback = 0): number {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  return Number(value);
}

export function decodeString(row: Row, column: string, fallback: string | null = null): string | null {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  return String(value);
}

export function decodeEpochMs(row: Row, column: string, fallback: number | null = null): number | null {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  return Number(value);
}

export function decodeJson<T>(row: Row, column: string, fallback: T | null = null): T | null {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

/** Bind-side counterpart of decodeBool — D1 rejects booleans. */
export function encodeBool(value: boolean | undefined | null): number {
  if (value === undefined || value === null) return 0;
  return value ? 1 : 0;
}

/** Bind-side counterpart of decodeEpochMs — D1 rejects Date objects. */
export function encodeEpochMs(value: Date | number | undefined | null): number | null {
  if (value === undefined || value === null) return null;
  return value instanceof Date ? value.getTime() : value;
}

/** Bind-side counterpart of decodeJson — D1 rejects objects. */
export function encodeJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

export async function firstRow(db: D1Db, sql: string, ...params: unknown[]): Promise<Row | null> {
  return db.prepare(sql).bind(...params).first();
}

export async function runStmt(db: D1Db, sql: string, ...params: unknown[]): Promise<number> {
  const result = await db.prepare(sql).bind(...params).run();
  return result.meta.changes ?? 0;
}
