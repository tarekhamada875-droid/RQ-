/**
 * Local vehicle service — the notebook-backed check-in/out brain.
 *
 * Same call shapes and response envelopes as the old server-backed service, so
 * `useVehicleOperations` can switch by flag without changing its UI logic:
 * the check-in result carries {vehicle, carsInside, dailyCount}.
 * No credits field (owner bug report 2026-12-19): the package model has no
 * client-side balance, and reporting a box remainder as `credits` made the
 * hook write it into a field that no longer exists.
 *
 * Error messages are the SAME Arabic strings the Worker sends for the same
 * domain errors (routes/helpers.ts), so the hook's existing matching — the
 * already-inside phrase match and the 409-learn envelope — behaves
 * identically offline.
 */

import { getCairoDateKey } from '../../server/projections';
import { calculateVehicleCost } from '../../shared/domain/vehicleCost';
import { getDeviceSessionUser } from '../services/deviceSession';
import type { Vehicle } from '../types';
import {
  notebookCheckIn,
  notebookCheckOut,
  notebookDeleteCar
} from './engine';
import { notifyNotebookChanged } from './notebookEvents';
import { getNotebook } from './notebookInstance';
import type { NotebookActor, NotebookStorage, NotebookSubscriber } from './types';

const SERVER_MESSAGES: Record<string, string> = {
  VEHICLE_ALREADY_INSIDE: 'هذه السيارة موجودة بالفعل بالداخل',
  MONTHLY_SUBSCRIBER_NOT_CHECKED_IN: 'هذه السيارة مسجلة كمشترك شهري',
  PACKAGE_EXPIRED: 'انتهت الباقة — جدّد الباقة قبل إدخال سيارات جديدة',
  GARAGE_CHECK_IN_LOCKED: 'تسجيل الدخول معطل حالياً لهذا الجراج',
  GARAGE_DELETION_IN_PROGRESS: 'الجراج في وضعية حذف حالياً',
  GARAGE_NOT_FOUND: 'لم يتم العثور على الجراج',
  VEHICLE_NOT_FOUND: 'لم يتم العثور على بيانات السيارة',
  VEHICLE_ALREADY_OUTSIDE: 'تم تسجيل خروج هذه السيارة بالفعل',
  CORRECTION_FORBIDDEN: 'CORRECTION_FORBIDDEN'
};

function serverMessage(error: string): string {
  return SERVER_MESSAGES[error] ?? error;
}

export interface LocalFirstVehicleService {
  /** The hook's subscriber pre-check, answered from the notebook (offline). */
  hasActiveSubscriber(garageId: string, plateRaw: string, plateNumber: string): Promise<boolean>;
  checkInVehicle(garageId: string, vehicleData: {
    plateNumber: string;
    plateNumberRaw?: string;
    type: string;
  }): Promise<
    | { success: true; data: Record<string, unknown> }
    | { success: false; error: string; envelope?: Record<string, unknown> }
  >;
  checkOutVehicle(garageId: string, vehicleId: string): Promise<
    | {
        success: true;
        cost: number;
        carsInside: number;
        totalVehiclesOut: number;
        todayRevenue: number;
        totalRevenue: number;
        todayCount: number;
        lastTransactionDate: string;
      }
    | { success: false; error: string }
  >;
  deleteVehicle(garageId: string, vehicleId: string): Promise<boolean>;
}

/**
 * The actor is the signed-in garage account (device session uid + the
 * garage's own entityId) — the delete rule compares accounts, so it must be
 * the REAL identity, never a placeholder.
 */
function buildActor(garageId: string): NotebookActor {
  const sessionUser = getDeviceSessionUser();
  return {
    uid: sessionUser?.uid || garageId,
    role: 'garage',
    entityId: garageId,
    staffName: 'مدير الجراج'
  };
}

export function createLocalVehicleService(getStorage: () => Promise<NotebookStorage> = getNotebook): LocalFirstVehicleService {
  return {
    async hasActiveSubscriber(_garageId, plateRaw, plateNumber) {
      const storage = await getStorage();
      const subscribers = await storage.listSubscribers();
      const subscriber: NotebookSubscriber | undefined =
        subscribers.find((s) => s.plateNumberRaw === plateRaw) ??
        subscribers.find((s) => s.plateNumber === plateNumber);
      if (!subscriber?.endDate) return false;
      const today = getCairoDateKey(new Date());
      return subscriber.endDate >= today;
    },

    async checkInVehicle(garageId, vehicleData) {
      const storage = await getStorage();
      const plateRaw = vehicleData.plateNumberRaw || vehicleData.plateNumber;
      const actor = buildActor(garageId);
      const result = await notebookCheckIn(storage, {
        plateRaw,
        plateNumber: vehicleData.plateNumber,
        type: vehicleData.type,
        today: getCairoDateKey(new Date()),
        actor,
        now: Date.now()
      });
      if (!result.ok) {
        const error = serverMessage(result.error);
        if (result.error === 'VEHICLE_ALREADY_INSIDE') {
          const existing = await storage.getCar(plateRaw);
          return {
            success: false,
            error,
            envelope: existing
              ? { vehicle: { ...existing, entryTime: new Date(existing.entryTime).toISOString() } }
              : undefined
          };
        }
        return { success: false, error };
      }

      notifyNotebookChanged();
      const profile = await storage.getGarageProfile();
      return {
        success: true,
        data: {
          vehicle: {
            id: result.car.plateNumberRaw,
            plateNumber: result.car.plateNumber,
            plateNumberRaw: result.car.plateNumberRaw,
            type: result.car.type,
            status: 'inside',
            entryTime: new Date(result.car.entryTime).toISOString(),
            staffName: result.car.enteredByName,
            isSubscriber: result.car.isSubscriber
          },
          carsInside: (await storage.listCarsInside()).length,
          dailyCount: profile?.todayCount ?? 0,
          lastTransactionDate: profile?.lastTransactionDate ?? getCairoDateKey(new Date())
          // NO `credits` here on purpose (owner bug report 2026-12-19): the
          // chip burn already refreshed the box card via the notebook change
          // signal. Reporting the box remainder as `credits` made the hook
          // write it into the SERVER wallet field, so the balance showed
          // box + box and dropped by 2 per car.
        }
      };
    },

    async checkOutVehicle(garageId, vehicleId) {
      const storage = await getStorage();
      const actor = buildActor(garageId);
      const result = await notebookCheckOut(storage, {
        plateRaw: vehicleId,
        today: getCairoDateKey(new Date()),
        actor,
        now: Date.now()
      });
      if (!result.ok) {
        return { success: false, error: serverMessage(result.error) };
      }
      notifyNotebookChanged();
      const profile = await storage.getGarageProfile();
      return {
        success: true,
        cost: result.cost,
        carsInside: (await storage.listCarsInside()).length,
        totalVehiclesOut: profile?.totalVehiclesOut ?? 0,
        todayRevenue: profile?.todayRevenue ?? 0,
        totalRevenue: profile?.totalRevenue ?? 0,
        todayCount: profile?.todayCount ?? 0,
        lastTransactionDate: profile?.lastTransactionDate ?? getCairoDateKey(new Date())
      };
    },

    async deleteVehicle(garageId, vehicleId) {
      const storage = await getStorage();
      const actor = buildActor(garageId);
      const result = await notebookDeleteCar(storage, {
        plateRaw: vehicleId,
        actor,
        today: getCairoDateKey(new Date()),
        now: Date.now()
      });
      if (!result.ok) {
        throw new Error(serverMessage(result.error));
      }
      notifyNotebookChanged();
      return true;
    }
  };
}

/** Live cost preview against the notebook's stamped rates. */
export async function notebookCostPreview(plateRaw: string): Promise<number | null> {
  const storage = await getNotebook();
  const [car, profile] = await Promise.all([storage.getCar(plateRaw), storage.getGarageProfile()]);
  if (!car || car.status !== 'inside') return null;
  if (!profile) return null;
  return calculateVehicleCost(car as unknown as Parameters<typeof calculateVehicleCost>[0], {
    hourlyRate: profile.hourlyRate,
    overnightRate: profile.overnightRate
  });
}

/**
 * Notebook twin of the old server vehicle lookup — answers the typed
 * plate from the phone itself so the red checkout button works with zero
 * network (RegistrationCard's debounced verification seam).
 */
export async function notebookGetVehicleDoc(plateRaw: string): Promise<Vehicle | null> {
  const storage = await getNotebook();
  const car = await storage.getCar(plateRaw);
  if (!car) return null;
  return {
    id: car.plateNumberRaw,
    plateNumber: car.plateNumber,
    plateNumberRaw: car.plateNumberRaw,
    type: car.type === 'overnight' ? 'overnight' : 'hourly',
    garageId: '',
    status: car.status,
    entryTime: new Date(car.entryTime).toISOString(),
    exitTime: car.exitTime ? new Date(car.exitTime).toISOString() : undefined,
    totalCost: car.totalCost ?? undefined,
    enteredByEntityId: car.enteredByEntityId,
    enteredByRole: car.enteredByRole === 'garage' ? 'garage' : car.enteredByRole === 'admin' ? 'admin' : null,
    enteredByName: car.enteredByName,
    isSubscriber: car.isSubscriber
  } as Vehicle;
}

/** App-wide singleton — created once, shared by every consumer. */
export const localVehicleService = createLocalVehicleService();

