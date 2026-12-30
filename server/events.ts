import { parseMoneyAmount } from './money';

export type DomainEventType =
  | 'vehicle_deleted'
  | 'subscriber_created'
  | 'subscriber_renewed'
  | 'subscriber_updated'
  | 'subscriber_deleted'
  | 'delegate_settled'
  | 'commission_earned'
  | 'package_activated';

type AggregateType = 'vehicle' | 'subscriber' | 'delegate' | 'garage';
export type EventPayload = Record<string, unknown>;

export interface DelegateSettledPayload extends EventPayload {
  delegateId: string;
  settlementId: string;
  previousRechargedAmount: number;
  settledAt: string;
}
export interface CommissionEarnedPayload extends EventPayload {
  delegateId: string;
  commissionAmount: number;
  earnedAt: string;
}

export interface DomainEvent {
  eventId: string;
  schemaVersion: number;
  garageId: string;
  aggregateType: AggregateType;
  aggregateId: string;
  eventType: DomainEventType;
  occurredAt: string;
  recordedAt: string;
  actorUid: string;
  actorRole: string;
  idempotencyKey?: string;
  correlationId?: string;
  operationId?: string;
  payload: EventPayload;
}

export interface CreateEventParams {
  garageId: string;
  aggregateType: AggregateType;
  aggregateId: string;
  eventType: DomainEventType;
  actorUid: string;
  actorRole: string;
  idempotencyKey?: string;
  correlationId?: string;
  operationId?: string;
  payload: EventPayload;
  eventCollectionPath?: string;
}

const EVENT_AGGREGATE_TYPES: Record<DomainEventType, AggregateType> = {
  vehicle_deleted: 'vehicle',
  subscriber_created: 'subscriber', subscriber_renewed: 'subscriber', subscriber_updated: 'subscriber', subscriber_deleted: 'subscriber',
  delegate_settled: 'delegate', commission_earned: 'delegate',
  package_activated: 'garage'
};
const SENSITIVE_KEYS = /pin|password|token|secret|privatekey|serviceaccount|authorization|cookie|salt/i;

type MoneyEventRule = {
  required: readonly string[];
  errorCode: string;
};

const MONEY_EVENT_RULES: Partial<Record<DomainEventType, MoneyEventRule>> = {
  delegate_settled: { required: ['previousRechargedAmount'], errorCode: 'INVALID_DELEGATE_SETTLEMENT_PAYLOAD' },
  commission_earned: { required: ['commissionAmount'], errorCode: 'INVALID_COMMISSION_PAYLOAD' }
};

function isValidEventMoneyAmount(value: unknown): value is number {
  return typeof value === 'number' && parseMoneyAmount(value) !== null;
}

export function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => SENSITIVE_KEYS.test(key) ? [] : [[key, redactSensitive(child)]]));
}

export function validateEventParams(params: CreateEventParams): void {
  if (EVENT_AGGREGATE_TYPES[params.eventType] !== params.aggregateType) throw new Error('INVALID_EVENT_AGGREGATE');
  if (!params.aggregateId || !params.eventType || !params.actorUid || !params.actorRole) throw new Error('INVALID_EVENT_ENVELOPE');
  if (JSON.stringify(params.payload).length > 32_000) throw new Error('EVENT_PAYLOAD_TOO_LARGE');
  const moneyRule = MONEY_EVENT_RULES[params.eventType];
  if (moneyRule) {
    for (const field of moneyRule.required) {
      if (!isValidEventMoneyAmount(params.payload[field])) throw new Error(moneyRule.errorCode);
    }
  }
  if (params.eventType === 'delegate_settled') {
    const p = params.payload as Partial<DelegateSettledPayload>;
    if (!p.delegateId || !p.settlementId || typeof p.previousRechargedAmount !== 'number' || !p.settledAt) throw new Error('INVALID_DELEGATE_SETTLEMENT_PAYLOAD');
  }
  if (params.eventType === 'commission_earned') {
    const p = params.payload as Partial<CommissionEarnedPayload>;
    if (!p.delegateId || typeof p.commissionAmount !== 'number' || !p.earnedAt) throw new Error('INVALID_COMMISSION_PAYLOAD');
  }
}
