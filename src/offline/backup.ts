import type {
  NotebookCarRecord,
  NotebookGarageProfile,
  NotebookStorage,
  NotebookSubscriber,
} from './types';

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

function isValidCar(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.plateNumberRaw === 'string'
    && value.id === value.plateNumberRaw
    && typeof value.plateNumber === 'string'
    && (value.status === 'inside' || value.status === 'outside')
    && typeof value.entryTime === 'number'
    && Number.isFinite(value.entryTime);
}

function isValidSubscriber(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.plateNumberRaw === 'string'
    && typeof value.plateNumber === 'string'
    && typeof value.startDate === 'string'
    && typeof value.endDate === 'string';
}

function isValidProfile(value: unknown): boolean {
  return value === null || (isRecord(value) && value.exists === true);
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
  if (backup.profile) await storage.putGarageProfile(backup.profile);
  await storage.replaceSubscribers(backup.subscribers);
  const existing = await storage.listCars();
  const incomingIds = new Set(backup.cars.map((car) => car.plateNumberRaw));
  for (const car of existing) {
    if (!incomingIds.has(car.plateNumberRaw)) await storage.deleteCar(car.plateNumberRaw);
  }
  for (const car of backup.cars) await storage.putCar(car);
}
