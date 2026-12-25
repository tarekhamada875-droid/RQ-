import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateDateRange } from '../../server/validation';

const serverValidation = readFileSync(join(process.cwd(), 'server/validation.ts'), 'utf8');

describe('calendar date validation contract', () => {
  it('delegates server calendar checks to the shared module', () => {
    expect(serverValidation).toContain("from '../shared/domain/subscriberDates'");
    expect(serverValidation).toContain('isCalendarDate(start)');
    expect(serverValidation).toContain('isValidSubscriberDateRange');
    expect(serverValidation).not.toContain('const parseDateKey');
  });

  it('preserves valid ranges and route error codes', () => {
    expect(validateDateRange('2026-09-13', '2026-09-13')).toEqual({
      startDate: '2026-09-13',
      endDate: '2026-09-13',
    });
    expect(() => validateDateRange('2026-02-30', '2026-03-01')).toThrowError(
      expect.objectContaining({ code: 'INVALID_SUBSCRIBER_DATES' }),
    );
    expect(() => validateDateRange('2026-10-01', '2026-09-13')).toThrowError(
      expect.objectContaining({ code: 'INVALID_SUBSCRIBER_DATE_RANGE' }),
    );
  });
});
