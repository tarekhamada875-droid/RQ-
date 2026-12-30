import { describe, expect, it } from 'vitest';
import {
  calculateSubscriberRenewalDates,
  decideSubscriberAdd,
  decideSubscriberDelete,
  decideSubscriberRenew,
  decideSubscriberUpdate,
  type SubscriberState,
} from './subscriberLifecycle';

const existing: SubscriberState = {
  plateNumber: 'ABC 123',
  plateNumberRaw: 'ABC123',
  startDate: '2026-09-01',
  endDate: '2026-09-30',
  ownerName: 'Owner',
};

describe('subscriber renewal dates', () => {
  const current = { startDate: '2026-09-01', endDate: '2026-09-30' };

  it('extends an active subscription from its current end date', () => {
    expect(calculateSubscriberRenewalDates(current, '2026-09-15', 'week')).toEqual({
      startDate: '2026-09-01',
      endDate: '2026-10-07',
    });
    expect(calculateSubscriberRenewalDates(current, '2026-09-15', 'two_weeks')).toEqual({
      startDate: '2026-09-01',
      endDate: '2026-10-14',
    });
    expect(calculateSubscriberRenewalDates(current, '2026-09-15', 'month')).toEqual({
      startDate: '2026-09-01',
      endDate: '2026-10-30',
    });
  });

  it('restarts an expired subscription on the Cairo business day', () => {
    expect(calculateSubscriberRenewalDates(current, '2026-10-05', 'week')).toEqual({
      startDate: '2026-10-05',
      endDate: '2026-10-12',
    });
  });

  it('clamps month-end renewals to the last day of the target month', () => {
    expect(calculateSubscriberRenewalDates(
      { startDate: '2026-01-01', endDate: '2026-01-31' },
      '2026-01-15',
      'month',
    )).toEqual({ startDate: '2026-01-01', endDate: '2026-02-28' });
    expect(calculateSubscriberRenewalDates(
      { startDate: '2024-01-01', endDate: '2024-01-31' },
      '2024-01-15',
      'month',
    )).toEqual({ startDate: '2024-01-01', endDate: '2024-02-29' });
  });

  it('rejects invalid date keys instead of guessing a renewal date', () => {
    expect(calculateSubscriberRenewalDates(current, 'not-a-date', 'week')).toBeNull();
    expect(calculateSubscriberRenewalDates(
      { startDate: '2026-09-01', endDate: 'not-a-date' },
      '2026-09-15',
      'week',
    )).toBeNull();
  });
});

describe('subscriber lifecycle decisions', () => {
  it('creates a subscriber from a valid command', () => {
    expect(decideSubscriberAdd(null, {
      plateNumber: 'ABC 123', plateNumberRaw: 'ABC123', startDate: '2026-09-01', endDate: '2026-09-30', ownerName: 'Owner',
    })).toEqual({ ok: true, value: { kind: 'created', state: existing } });
  });

  it('rejects duplicate creation and reversed dates', () => {
    expect(decideSubscriberAdd(existing, { plateNumber: 'ABC 123', plateNumberRaw: 'ABC123', startDate: '2026-09-01', endDate: '2026-09-30' })).toEqual({ ok: false, error: 'SUBSCRIBER_ALREADY_EXISTS' });
    expect(decideSubscriberAdd(null, { plateNumber: 'ABC 123', plateNumberRaw: 'ABC123', startDate: '2026-10-01', endDate: '2026-09-30' })).toEqual({ ok: false, error: 'INVALID_SUBSCRIBER_DATE_RANGE' });
  });

  it('renews an existing subscriber and rejects a missing one', () => {
    expect(decideSubscriberRenew(existing, { startDate: '2026-10-01', endDate: '2026-10-31' })).toEqual({ ok: true, value: { kind: 'renewed', state: { ...existing, startDate: '2026-10-01', endDate: '2026-10-31' } } });
    expect(decideSubscriberRenew(null, { startDate: '2026-10-01', endDate: '2026-10-31' })).toEqual({ ok: false, error: 'SUBSCRIBER_NOT_FOUND' });
  });

  it('updates mutable fields but protects the plate identity', () => {
    expect(decideSubscriberUpdate(existing, { startDate: existing.startDate, endDate: existing.endDate, ownerName: 'New owner' })).toEqual({ ok: true, value: { kind: 'updated', state: { ...existing, ownerName: 'New owner' } } });
    expect(decideSubscriberUpdate(existing, { startDate: existing.startDate, endDate: existing.endDate, plateNumberRaw: 'XYZ999' })).toEqual({ ok: false, error: 'SUBSCRIBER_PLATE_IMMUTABLE' });
  });

  it('deletes an existing subscriber and reports missing records', () => {
    expect(decideSubscriberDelete(existing)).toEqual({ ok: true, value: { kind: 'deleted' } });
    expect(decideSubscriberDelete(null)).toEqual({ ok: false, error: 'SUBSCRIBER_NOT_FOUND' });
  });
});
