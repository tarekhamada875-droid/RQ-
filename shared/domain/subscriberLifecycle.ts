import { isCalendarDate, isValidSubscriberDateRange } from './subscriberDates';
import { shiftCairoDateKey, shiftCairoDateKeyMonths } from './cairoDate';

export { isValidSubscriberDateRange } from './subscriberDates';

export type SubscriberLifecycleError =
  | 'SUBSCRIBER_ALREADY_EXISTS'
  | 'SUBSCRIBER_NOT_FOUND'
  | 'INVALID_SUBSCRIBER_DATE_RANGE'
  | 'SUBSCRIBER_PLATE_IMMUTABLE';

export type SubscriberLifecycleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SubscriberLifecycleError };

export interface SubscriberState {
  readonly plateNumber: string;
  readonly plateNumberRaw: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly ownerName?: string;
  readonly phone?: string;
  readonly notes?: string;
}

export interface SubscriberDates {
  readonly startDate: string;
  readonly endDate: string;
}

export type SubscriberRenewalType = 'week' | 'two_weeks' | 'month';

export function calculateSubscriberRenewalDates(
  current: SubscriberDates,
  todayDateKey: string,
  type: SubscriberRenewalType,
): SubscriberDates | null {
  if (!isValidSubscriberDateRange(current) || !isCalendarDate(todayDateKey)) return null;
  const extendsCurrent = current.endDate >= todayDateKey;
  const baseDate = extendsCurrent ? current.endDate : todayDateKey;
  let endDate: string;
  if (type === 'week') endDate = shiftCairoDateKey(baseDate, 7);
  else if (type === 'two_weeks') endDate = shiftCairoDateKey(baseDate, 14);
  else if (type === 'month') endDate = shiftCairoDateKeyMonths(baseDate, 1);
  else return null;
  if (!endDate) return null;
  return {
    startDate: extendsCurrent ? current.startDate : todayDateKey,
    endDate,
  };
}

export interface AddSubscriberCommand extends SubscriberDates {
  readonly plateNumber: string;
  readonly plateNumberRaw: string;
  readonly ownerName?: string;
  readonly phone?: string;
  readonly notes?: string;
}

export interface UpdateSubscriberCommand extends SubscriberDates {
  readonly plateNumber?: string;
  readonly plateNumberRaw?: string;
  readonly ownerName?: string;
  readonly phone?: string;
  readonly notes?: string;
}

export interface SubscriberTransition {
  readonly kind: 'created' | 'renewed' | 'updated' | 'deleted';
  readonly state?: SubscriberState;
}

export function decideSubscriberAdd(
  current: SubscriberState | null,
  command: AddSubscriberCommand,
): SubscriberLifecycleResult<SubscriberTransition> {
  if (current) return { ok: false, error: 'SUBSCRIBER_ALREADY_EXISTS' };
  if (!isValidSubscriberDateRange(command)) return { ok: false, error: 'INVALID_SUBSCRIBER_DATE_RANGE' };
  return {
    ok: true,
    value: {
      kind: 'created',
      state: {
        plateNumber: command.plateNumber,
        plateNumberRaw: command.plateNumberRaw,
        startDate: command.startDate,
        endDate: command.endDate,
        ...(command.ownerName !== undefined ? { ownerName: command.ownerName } : {}),
        ...(command.phone !== undefined ? { phone: command.phone } : {}),
        ...(command.notes !== undefined ? { notes: command.notes } : {}),
      },
    },
  };
}

export function decideSubscriberRenew(
  current: SubscriberState | null,
  dates: SubscriberDates,
): SubscriberLifecycleResult<SubscriberTransition> {
  if (!current) return { ok: false, error: 'SUBSCRIBER_NOT_FOUND' };
  if (!isValidSubscriberDateRange(dates)) return { ok: false, error: 'INVALID_SUBSCRIBER_DATE_RANGE' };
  return { ok: true, value: { kind: 'renewed', state: { ...current, ...dates } } };
}

export function decideSubscriberUpdate(
  current: SubscriberState | null,
  command: UpdateSubscriberCommand,
): SubscriberLifecycleResult<SubscriberTransition> {
  if (!current) return { ok: false, error: 'SUBSCRIBER_NOT_FOUND' };
  if (command.plateNumberRaw !== undefined && command.plateNumberRaw !== current.plateNumberRaw) {
    return { ok: false, error: 'SUBSCRIBER_PLATE_IMMUTABLE' };
  }
  if (command.plateNumber !== undefined && command.plateNumberRaw === undefined && command.plateNumber !== current.plateNumber) {
    return { ok: false, error: 'SUBSCRIBER_PLATE_IMMUTABLE' };
  }
  if (!isValidSubscriberDateRange(command)) return { ok: false, error: 'INVALID_SUBSCRIBER_DATE_RANGE' };
  const { plateNumber: _plateNumber, plateNumberRaw: _plateNumberRaw, ...safeCommand } = command;
  return { ok: true, value: { kind: 'updated', state: { ...current, ...safeCommand } } };
}

export function decideSubscriberDelete(
  current: SubscriberState | null,
): SubscriberLifecycleResult<SubscriberTransition> {
  if (!current) return { ok: false, error: 'SUBSCRIBER_NOT_FOUND' };
  return { ok: true, value: { kind: 'deleted' } };
}
