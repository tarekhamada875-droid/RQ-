/**
 * Notebook reports — the garage's private numbers, answered from the phone
 * (owner plan: "reports all local").
 *
 * Every entry in the notebook is a PAID entry (active monthly subscribers
 * are ignored at check-in — subscriptions and vehicle tracking are separate
 * systems), so summing totalCost over the history IS the garage's collected
 * cash. Both reports are computed from
 * the diary — daily sums today's Cairo-day exits, monthly walks the last
 * 30 Cairo days. No stored "today" counters exist to go stale.
 */

import { getCairoDateKey, shiftCairoDateKey } from '../../shared/domain/cairoDate';
import type { NotebookGarageProfile, NotebookStorage } from './types';

export interface NotebookDailyReport {
  totalExited: number;
  hourlyExited: number;
  overnightExited: number;
  todayRevenue: number;
}

export interface NotebookMonthlyReport {
  totalRevenue: number;
  daysWithData: number;
}

const MONTHLY_WINDOW_DAYS = 30;

export async function notebookDailyReport(storage: NotebookStorage): Promise<NotebookDailyReport> {
  const profile: NotebookGarageProfile | null = await storage.getGarageProfile();
  if (!profile?.exists) {
    return { totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 };
  }

  const today = getCairoDateKey(new Date());
  const exitedToday = (await storage.listCars()).filter(
    (car) => car.status === 'outside' && Number.isFinite(car.exitTime) && getCairoDateKey(new Date(car.exitTime as number)) === today
  );
  const todayRevenue = exitedToday.reduce((sum, car) => sum + (Number(car.totalCost) || 0), 0);

  return {
    totalExited: exitedToday.length,
    hourlyExited: exitedToday.filter((car) => car.type !== 'overnight').length,
    overnightExited: exitedToday.filter((car) => car.type === 'overnight').length,
    todayRevenue
  };
}

export async function notebookMonthlyReport(storage: NotebookStorage): Promise<NotebookMonthlyReport> {
  const today = getCairoDateKey(new Date());
  const cutoff = shiftCairoDateKey(today, -(MONTHLY_WINDOW_DAYS - 1));
  const cars = await storage.listCars();
  const revenuePerDay = new Map<string, number>();

  for (const car of cars) {
    if (car.status !== 'outside') continue;
    const exitMs = car.exitTime;
    if (typeof exitMs !== 'number' || !Number.isFinite(exitMs)) continue;
    const day = getCairoDateKey(new Date(exitMs));
    if (!day || day < cutoff) continue;
    const cost = car.totalCost ?? 0;
    if (cost <= 0) continue;
    revenuePerDay.set(day, (revenuePerDay.get(day) ?? 0) + cost);
  }

  let totalRevenue = 0;
  for (const revenue of revenuePerDay.values()) totalRevenue += revenue;

  return { totalRevenue: Math.round(totalRevenue * 100) / 100, daysWithData: revenuePerDay.size };
}
