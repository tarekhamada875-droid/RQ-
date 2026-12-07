/**
 * D1 read port — the vehicle BFF doors (Phase 3 PR 6): inside list,
 * by-plate lookup, day history from activity_logs.
 */
import type { D1Db, Row } from '../repos/rows';
import { getVehicleDoc, listVehiclesInside } from '../repos/vehicles';
import { listActivityLogsInRange } from '../repos/activityLogs';
import { safeDateMillis } from '../../workerReadHelpers';

/** GET /api/vehicles/inside — newest 1000 inside vehicles, freshest first. */
export async function vehiclesInsideDoor(
  db: D1Db,
  garageId: string
): Promise<{ vehicles: Row[]; count: number; truncated: boolean }> {
  const page = await listVehiclesInside(db, garageId, 1000);
  const vehicles = page.docs
    .sort((a, b) => safeDateMillis(b.entryTime) - safeDateMillis(a.entryTime));
  return { vehicles, count: vehicles.length, truncated: page.truncated };
}

/** GET /api/vehicles/by-plate — 200 with vehicle:null when never registered. */
export async function vehicleByPlateDoor(
  db: D1Db,
  garageId: string,
  plateRaw: string
): Promise<{ vehicle: Row | null }> {
  return { vehicle: await getVehicleDoc(db, garageId, plateRaw) };
}

/** GET /api/vehicles/history — the day's activity logs, newest first. */
export async function vehicleHistoryDoor(
  db: D1Db,
  garageId: string,
  startMs: number,
  endMs: number,
  limit: number
): Promise<{ logs: Row[]; count: number }> {
  const page = await listActivityLogsInRange(db, garageId, startMs, endMs, limit, null);
  return { logs: page.docs, count: page.docs.length };
}
