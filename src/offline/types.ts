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
  todayCount: number;
  lastTransactionDate: string | null;
  /** Cash the garage collected today (check-out revenue) — garage-private. */
  todayRevenue: number;
  /** Lifetime cash the garage collected — garage-private. */
  totalRevenue: number;
  totalVehiclesOut: number;
}

export interface ChipBoxState {
  readonly boxId: string;
  readonly token: string;
  readonly chips: number;
  readonly deviceId: string;
  readonly issuedAt: number;
  /** Burned chip sequence numbers, in burn order. Length = chips spent. */
  readonly burnedSeqs: number[];
  /** Which plate burned which chip — the settlement receipt. */
  readonly burnedPlates: Record<number, string>;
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
  /** Which chip of the active box this entry burned (1-based). Null for subscriber (free) entries. */
  readonly chipSeq: number | null;
}

export interface NotebookSubscriber {
  readonly id: string;
  readonly plateNumber: string;
  readonly plateNumberRaw: string;
  readonly name?: string;
  readonly startDate: string;
  readonly endDate: string;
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
  /** Full replace — used by the online-moments sync and by tests. */
  replaceSubscribers(subscribers: NotebookSubscriber[]): Promise<void>;
  getBox(): Promise<ChipBoxState | null>;
  putBox(box: ChipBoxState): Promise<void>;
  clearBox(): Promise<void>;
}

export type NotebookCheckInOutcome =
  | {
      ok: true;
      car: NotebookCarRecord;
      chipSeq: number | null;
      chipsRemaining: number | null;
      isNewDay: boolean;
    }
  | { ok: false; error: string };

export type NotebookCheckOutOutcome =
  | { ok: true; car: NotebookCarRecord; cost: number }
  | { ok: false; error: string };

export type NotebookDeleteOutcome = { ok: true } | { ok: false; error: string };
