import { addMoney, parseMoneyAmount } from './money';

export interface DailyReportAggregate {
  totalExited: number;
  hourlyExited: number;
  overnightExited: number;
  grossRevenue: number;
}

export interface CheckoutReportDelta {
  type?: unknown;
  amount?: unknown;
}

function finiteCount(value: unknown): number {
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.floor(Number(value)) : 0;
}

export function emptyDailyReportAggregate(): DailyReportAggregate {
  return {
    totalExited: 0,
    hourlyExited: 0,
    overnightExited: 0,
    grossRevenue: 0
  };
}

export function applyCheckoutReportDelta(
  current: Partial<DailyReportAggregate> | null | undefined,
  delta: CheckoutReportDelta
): DailyReportAggregate {
  const type = delta.type === 'overnight' ? 'overnight' : 'hourly';
  const amount = parseMoneyAmount(delta.amount) ?? 0;

  return {
    totalExited: finiteCount(current?.totalExited) + 1,
    hourlyExited: finiteCount(current?.hourlyExited) + (type === 'hourly' ? 1 : 0),
    overnightExited: finiteCount(current?.overnightExited) + (type === 'overnight' ? 1 : 0),
    grossRevenue: addMoney(parseMoneyAmount(current?.grossRevenue) ?? 0, amount)
  };
}
