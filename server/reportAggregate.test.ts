import { describe, expect, it } from 'vitest';
import { applyCheckoutReportDelta, emptyDailyReportAggregate } from './reportAggregate';

describe('daily report aggregate', () => {
  it('accumulates type and revenue metrics without activity-log reads', () => {
    let aggregate = emptyDailyReportAggregate();
    aggregate = applyCheckoutReportDelta(aggregate, { type: 'hourly', amount: 35 });
    aggregate = applyCheckoutReportDelta(aggregate, { type: 'overnight', amount: 50 });
    aggregate = applyCheckoutReportDelta(aggregate, { type: 'overnight', amount: 20 });

    expect(aggregate).toEqual({
      totalExited: 3,
      hourlyExited: 1,
      overnightExited: 2,
      grossRevenue: 105
    });
  });

  it('ignores malformed existing totals and defaults missing type safely', () => {
    const aggregate = applyCheckoutReportDelta({
      totalExited: 'bad' as any,
      hourlyExited: -10,
      overnightExited: Number.NaN,
      grossRevenue: Number.POSITIVE_INFINITY
    }, { amount: '12.50' });

    expect(aggregate).toEqual({
      totalExited: 1,
      hourlyExited: 1,
      overnightExited: 0,
      grossRevenue: 12.5
    });
  });
});
