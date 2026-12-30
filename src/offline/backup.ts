import type {
  NotebookCarRecord,
  NotebookGarageProfile,
  NotebookStorage,
  NotebookSubscriber,
} from './types';
import { isCalendarDate, isValidSubscriberDateRange } from '../../shared/domain/subscriberDates';

export const BACKUP_FORMAT = 'rq-garage-backup';
export const BACKUP_VERSION = 1;

export interface GarageBackupFile {
  format: typeof BACKUP_FORMAT;
  version: number;
  garageId: string;
  createdAt: number;
  profile: NotebookGarageProfile | null;
  cars: NotebookCarRecord[];
  subscribers: NotebookSubscriber[];
}

export type BackupParseError = 'not-backup' | 'wrong-garage' | 'unsupported-version';

export type BackupParseResult =
  | { ok: true; backup: GarageBackupFile }
  | { ok: false; error: BackupParseError };

export async function buildBackup(
  storage: NotebookStorage,
  garageId: string,
  now: number = Date.now(),
): Promise<GarageBackupFile> {
  const [profile, cars, subscribers] = await Promise.all([
    storage.getGarageProfile(),
    storage.listCars(),
    storage.listSubscribers(),
  ]);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    garageId,
    createdAt: now,
    profile,
    cars,
    subscribers,
  };
}

function backupDateString(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('ar-EG', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export function backupFileName(garageName: string, createdAt: number = Date.now()): string {
  const safeName =
    garageName
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, ' ')
      .trim() || 'جراج';
  return `نسخة ${safeName} ${backupDateString(createdAt)}.json`;
}

export function backupFingerprint(backup: GarageBackupFile): string {
  const json = JSON.stringify({
    profile: backup.profile,
    cars: backup.cars,
    subscribers: backup.subscribers,
  });
  let hash = 5381;
  for (let i = 0; i < json.length; i += 1) {
    hash = ((hash << 5) + hash + json.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableFiniteNumber(value: unknown): boolean {
  return value === null || isFiniteNumber(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isValidCar(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const {
    id,
    plateNumberRaw,
    plateNumber,
    type,
    status,
    isSubscriber,
    entryTime,
    exitTime,
    totalCost,
    enteredByUid,
    enteredByEntityId,
    enteredByRole,
    enteredByName,
  } = value;
  if (
    typeof id !== 'string' || id.length === 0
    || typeof plateNumberRaw !== 'string' || plateNumberRaw.length === 0
    || id !== plateNumberRaw
    || typeof plateNumber !== 'string' || plateNumber.length === 0
    || typeof type !== 'string' || type.length === 0
    || (status !== 'inside' && status !== 'outside')
    || typeof isSubscriber !== 'boolean'
    || !isNonNegativeFiniteNumber(entryTime)
    || typeof enteredByUid !== 'string'
    || (enteredByEntityId !== null && typeof enteredByEntityId !== 'string')
    || typeof enteredByRole !== 'string'
    || typeof enteredByName !== 'string'
  ) return false;
  if (status === 'inside') return exitTime === null && totalCost === null;
  return isNonNegativeFiniteNumber(exitTime)
    && isNonNegativeFiniteNumber(totalCost)
    && exitTime >= entryTime;
}

function isValidSubscriber(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { id, plateNumberRaw, plateNumber, startDate, endDate, name, ownerName, phone, garageId, createdAt } = value;
  if (typeof id !== 'string' || id.length === 0
    || typeof plateNumberRaw !== 'string' || plateNumberRaw.length === 0
    || typeof plateNumber !== 'string' || plateNumber.length === 0) return false;
  if (typeof startDate !== 'string' || typeof endDate !== 'string') return false;
  if (name !== undefined && typeof name !== 'string') return false;
  if (ownerName !== undefined && typeof ownerName !== 'string') return false;
  if (phone !== undefined && typeof phone !== 'string') return false;
  if (garageId !== undefined && typeof garageId !== 'string') return false;
  if (createdAt !== undefined && !isNonNegativeFiniteNumber(createdAt)) return false;
  return isValidSubscriberDateRange({ startDate, endDate });
}

function isValidSubscriberSyncCursor(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function isValidProfile(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value) || value.exists !== true) return false;
  return typeof value.isDeleting === 'boolean'
    && typeof value.isLocked === 'boolean'
    && typeof value.isSuspended === 'boolean'
    && isNonNegativeFiniteNumber(value.hourlyRate)
    && isNonNegativeFiniteNumber(value.overnightRate)
    && (value.lastTransactionDate === null || isCalendarDate(value.lastTransactionDate))
    && isNonNegativeFiniteNumber(value.totalRevenue)
    && isNonNegativeFiniteNumber(value.totalVehiclesOut)
    && isNullableFiniteNumber(value.packageEndsAt)
    && isNullableFiniteNumber(value.subscribersSyncedAt)
    && isValidSubscriberSyncCursor(value.subscribersSyncCursor);
}

export function parseBackup(raw: string, expectedGarageId: string): BackupParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'not-backup' };
  }
  if (!isRecord(data)) {
    return { ok: false, error: 'not-backup' };
  }
  const record = data;
  if (record.format !== BACKUP_FORMAT) return { ok: false, error: 'not-backup' };
  if (typeof record.version !== 'number' || !Number.isInteger(record.version) || record.version < 1 || record.version > BACKUP_VERSION) {
    return { ok: false, error: 'unsupported-version' };
  }
  if (typeof record.garageId !== 'string' || record.garageId !== expectedGarageId) {
    return { ok: false, error: 'wrong-garage' };
  }
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt) || !isValidProfile(record.profile)) {
    return { ok: false, error: 'not-backup' };
  }
  if (!Array.isArray(record.cars) || !Array.isArray(record.subscribers)) {
    return { ok: false, error: 'not-backup' };
  }
  if (!record.cars.every(isValidCar) || !record.subscribers.every(isValidSubscriber)) {
    return { ok: false, error: 'not-backup' };
  }
  return { ok: true, backup: data as unknown as GarageBackupFile };
}

export async function restoreBackup(
  storage: NotebookStorage,
  backup: GarageBackupFile,
): Promise<void> {
  await storage.replaceNotebook({
    profile: backup.profile,
    cars: backup.cars,
    subscribers: backup.subscribers,
  });
}
