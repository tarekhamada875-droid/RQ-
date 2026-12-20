/**
 * Test double for Cloudflare D1 — the only database double in the test suite
 * (Phase 2 PR 4 of the Firebase-to-Cloudflare migration; the legacy
 * Firestore double was removed after all tests moved to D1).
 *
 * Backed by better-sqlite3 over an in-memory database, it implements the
 * slice of the real D1Database API the repos use:
 *
 *   db.prepare(sql).bind(...values).first(column?)   → row object | null
 *   db.prepare(sql).bind(...values).run()            → { success, meta }
 *   db.prepare(sql).bind(...values).all()            → { results }
 *   db.batch([stmt, ...])                            → atomic multi-write
 *   db.exec(sql)                                     → line-oriented DDL/DML
 *
 * CONTRACT
 *   - Created FRESH per test (never shared across tests) and migrations are
 *     applied by the helper.
 *   - batch() is ATOMIC: any failing statement rolls back the whole batch.
 *     This mirrors real D1 (verified in the Phase 2 D1 spike) and is the
 *     replacement for Firestore transactions — there is no interactive
 *     transaction API to port.
 *   - Binding rules match real D1: only number | string | null | Uint8Array
 *     are accepted. Booleans, undefined, Dates and objects THROW — the repo
 *     layer must convert (epoch-ms integers for timestamps, 0/1 for
 *     booleans, JSON strings for maps). Throwing here surfaces conversion
 *     bugs in tests instead of silently corrupting data in production.
 *   - Column values come back as number | string | null, exactly like D1.
 */
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

type D1Value = number | string | null | Uint8Array;

export interface D1Result {
  results?: Array<Record<string, unknown>>;
  success: boolean;
  meta: { changes?: number; last_row_id?: number; duration?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first(column?: string): Promise<Record<string, unknown> | null>;
  run(): Promise<D1Result>;
  all(): Promise<D1Result>;
}

export interface D1TestDatabase {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
  exec(sql: string): Promise<{ count: number }>;
}

const RUN_SYNC = Symbol('testD1.runSync');

interface RunnableSync {
  [RUN_SYNC](): D1Result;
}

function assertBindable(value: unknown): D1Value {
  if (value === null) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'boolean') {
    throw new TypeError('D1 does not accept boolean binds — convert to 0/1 at the repo layer');
  }
  if (typeof value === 'undefined') {
    throw new TypeError('D1 does not accept undefined binds — convert to null at the repo layer');
  }
  if (value instanceof Date) {
    throw new TypeError('D1 does not accept Date binds — convert to epoch-ms integers at the repo layer');
  }
  throw new TypeError(`D1 bind values must be number | string | null | Uint8Array — got ${typeof value}`);
}

function convertRow(row: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!row) return null;
  return { ...row };
}

class TestD1PreparedStatement implements D1PreparedStatement, RunnableSync {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly sql: string,
    private readonly values: D1Value[] = []
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new TestD1PreparedStatement(this.sqlite, this.sql, values.map(assertBindable));
  }

  [RUN_SYNC](): D1Result {
    const started = Date.now();
    const info = this.sqlite.prepare(this.sql).run(...this.values);
    return {
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
        duration: Date.now() - started
      }
    };
  }

  async first(column?: string): Promise<Record<string, unknown> | null> {
    const row = convertRow(this.sqlite.prepare(this.sql).get(...this.values) as Record<string, unknown> | undefined);
    if (row === null) return null;
    if (column === undefined) return row;
    if (!Object.prototype.hasOwnProperty.call(row, column)) {
      throw new Error(`D1_FIRST_COLUMN_NOT_FOUND: ${column}`);
    }
    return row[column] as Record<string, unknown>;
  }

  async run(): Promise<D1Result> {
    return this[RUN_SYNC]();
  }

  async all(): Promise<D1Result> {
    const started = Date.now();
    const rows = this.sqlite.prepare(this.sql).all(...this.values) as Array<Record<string, unknown>>;
    return {
      results: rows.map((row) => convertRow(row) as Record<string, unknown>),
      success: true,
      meta: { duration: Date.now() - started }
    };
  }
}

export class TestD1 implements D1TestDatabase {
  constructor(private readonly sqlite: Database.Database) {}

  prepare(sql: string): D1PreparedStatement {
    return new TestD1PreparedStatement(this.sqlite, sql);
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    const results: D1Result[] = [];
    const run = this.sqlite.transaction(() => {
      for (const statement of statements) {
        results.push((statement as unknown as RunnableSync)[RUN_SYNC]());
      }
    });
    run.immediate();
    return results;
  }

  async exec(sql: string): Promise<{ count: number }> {
    // Real D1's exec is line-oriented: one statement per line, empty lines
    // skipped (confirmed in the Phase 2 spike — multi-line statements fail
    // with SQLITE_ERROR/incomplete input).
    const lines = sql.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
    let count = 0;
    for (const line of lines) {
      this.sqlite.exec(line);
      count += 1;
    }
    return { count };
  }
}

export function applyD1Migrations(sqlite: Database.Database, migrationsDir?: string): void {
  const dir = migrationsDir || join(process.cwd(), 'server', 'db', 'migrations');
  const files = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    sqlite.exec(readFileSync(join(dir, file), 'utf8'));
  }
}

export function createTestD1(): TestD1 {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  applyD1Migrations(sqlite);
  return new TestD1(sqlite);
}
