/**
 * Notebook types — the garage phone's private data model (local-first
 * Phase 3). The notebook lives ON the device; the server never sees it.
 *
 * Deliberate difference from the server door: a finished visit STAYS in the
 * notebook with status 'outside' instead of being deleted. The server
 * deletes visits (owner decision D5 — the server keeps no car data), but
 * the notebook is the garage's own history store feeding its reports, and
 * decideVehicleCheckIn accepts an explicitly-'outside' record for re-entry
 * exactly like a missing one.
 */

export interface NotebookActor {
  readonly uid: string;
  readonly role: string;
  readonly entityId: string | null;
  readonly staffName: string;
}

export interface NotebookGarageProfile {
  readonly exists: true;
  readonly isDeleting: boolean;
  readonly isLocked: boolean;
  readonly isSuspended: boolean;
  readonly hourlyRate: number;
  readonly overnightRate: number;
  lastTransactionDate: string | null;
  /** Lifetime cash the garage collected — garage-private. */
  totalRevenue: number;
  totalVehiclesOut: number;
  /**
   * The immutable expiry date stamped in the notebook (subscription-package
   * model, owner decision 2026-12-19): the phone knows ONLY this date, no
   * money lives on the device. Check-ins are refused once it passes; check-
   * outs always work.
   */
  packageEndsAt: number | null;
  /**
   * Subscriber sync position. subscribersSyncedAt is the legacy server-clock
   * watermark; subscribersSyncCursor is the optional database event cursor.
   * Missing values require the next sync to establish a full position.
   */
  subscribersSyncedAt: number | null;
  subscribersSyncCursor?: number | null;
}

export interface NotebookCarRecord {
  readonly id: string;
  readonly plateNumber: string;
  readonly plateNumberRaw: string;
  readonly type: string;
  status: 'inside' | 'outside';
  readonly isSubscriber: boolean;
  readonly entryTime: number;
  exitTime: number | null;
  totalCost: number | null;
  readonly enteredByUid: string;
  readonly enteredByEntityId: string | null;
  readonly enteredByRole: string;
  readonly enteredByName: string;
}

export interface NotebookSubscriber {
  readonly id: string;
  readonly plateNumber: string;
  readonly plateNumberRaw: string;
  readonly name?: string;
  readonly ownerName?: string;
  readonly phone?: string;
  readonly garageId?: string;
  readonly createdAt?: number;
  readonly startDate: string;
  readonly endDate: string;
}

export interface NotebookSnapshot {
  profile: NotebookGarageProfile | null;
  cars: NotebookCarRecord[];
  subscribers: NotebookSubscriber[];
}

export interface NotebookStorage {
  getGarageProfile(): Promise<NotebookGarageProfile | null>;
  putGarageProfile(profile: NotebookGarageProfile): Promise<void>;
  getCar(plateRaw: string): Promise<NotebookCarRecord | null>;
  putCar(car: NotebookCarRecord): Promise<void>;
  deleteCar(plateRaw: string): Promise<void>;
  listCarsInside(): Promise<NotebookCarRecord[]>;
  /** Full history (inside + exited) — the garage-private report store. */
  listCars(): Promise<NotebookCarRecord[]>;
  listSubscribers(): Promise<NotebookSubscriber[]>;
  /** Full replace — used by the reconciliation fallback and by tests. */
  replaceSubscribers(subscribers: NotebookSubscriber[]): Promise<void>;
  replaceNotebook(snapshot: NotebookSnapshot): Promise<void>;
  /** Delta-sync upsert — idempotent, keyed by id. */
  putSubscriber(subscriber: NotebookSubscriber): Promise<void>;
  /** Delta-sync tombstone — a no-op when the id is unknown. */
  deleteSubscriberById(id: string): Promise<void>;
}

export type NotebookCheckInOutcome =
  | { ok: true; car: NotebookCarRecord }
  | { ok: true; ignored: true }
  | { ok: false; error: string };

export type NotebookCheckOutOutcome =
  | { ok: true; car: NotebookCarRecord; cost: number }
  | { ok: false; error: string };

export type NotebookDeleteOutcome = { ok: true } | { ok: false; error: string };
