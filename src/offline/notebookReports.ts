/**
 * Notebook reports — the garage's private numbers, answered from the phone
 * (owner plan: "reports all local").
 *
 * Every entry in the notebook is a PAID entry (active subscribers are
 * refused at check-in, owner decision 1B), so summing totalCost over the
 * history IS the garage's collected cash. The daily report reads the
 * profile counters (same numbers the dashboard shows); the monthly report
 * walks the last 30 Cairo days of the history.
 */

import { getCairoDateKey } from '../../shared/domain/cairoDate';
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

  return {
    totalExited: exitedToday.length,
    hourlyExited: exitedToday.filter((car) => car.type !== 'overnight').length,
    overnightExited: exitedToday.filter((car) => car.type === 'overnight').length,
    todayRevenue: profile.todayRevenue ?? 0
  };
}

export async function notebookMonthlyReport(storage: NotebookStorage): Promise<NotebookMonthlyReport> {
  const cutoff = Date.now() - MONTHLY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const cars = await storage.listCars();
  const revenuePerDay = new Map<string, number>();

  for (const car of cars) {
    const exitMs = car.exitTime;
    if (typeof exitMs !== 'number' || !Number.isFinite(exitMs) || exitMs < cutoff) continue;
    const cost = car.totalCost ?? 0;
    if (cost <= 0) continue;
    const day = getCairoDateKey(new Date(exitMs));
    revenuePerDay.set(day, (revenuePerDay.get(day) ?? 0) + cost);
  }

  let totalRevenue = 0;
  for (const revenue of revenuePerDay.values()) totalRevenue += revenue;

  return { totalRevenue: Math.round(totalRevenue * 100) / 100, daysWithData: revenuePerDay.size };
}
