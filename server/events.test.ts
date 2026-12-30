import { describe, it, expect } from 'vitest';
import { redactSensitive, validateEventParams } from './events';
import { createTestD1 } from './db/testD1';
import { insertDomainEventD1 } from './db/repos/events';

describe('redactSensitive', () => {
  it('removes exact sensitive keys', () => {
    expect(redactSensitive({ pin: '1234', password: 'pw', token: 'tok', priceEgp: 100 })).toEqual({
      priceEgp: 100
    });
  });

  it('removes sensitive key variants such as pinHash, accessToken and lookupSalt', () => {
    const result = redactSensitive({
      packageId: 'pkg-1',
      priceEgp: 100,
      pinHash: 'secret-hash',
      pinLookupHash: 'lookup-hash',
      accessToken: 'tok',
      sessionToken: 'tok-2',
      lookupSalt: 'salt-value',
      nested: { delegateId: 'del-1', password: 'pw' }
    });
    expect(result).toEqual({
      packageId: 'pkg-1',
      priceEgp: 100,
      nested: { delegateId: 'del-1' }
    });
  });

  it('redacts inside arrays recursively', () => {
    expect(redactSensitive([{ delegateId: 'del-1', apiToken: 'tok' }])).toEqual([{ delegateId: 'del-1' }]);
  });
});

describe('validateEventParams', () => {
  it('accepts a valid package_activated event', () => {
    expect(() => validateEventParams({
      garageId: 'g1',
      aggregateType: 'garage',
      aggregateId: 'g1',
      eventType: 'package_activated',
      actorUid: 'u1',
      actorRole: 'admin',
      payload: { packageId: 'p1', days: 30, priceEgp: 100 }
    })).not.toThrow();
  });

  it('rejects an event whose aggregate type does not match its type', () => {
    expect(() => validateEventParams({
      garageId: 'g1',
      aggregateType: 'delegate',
      aggregateId: 'd1',
      eventType: 'package_activated',
      actorUid: 'u1',
      actorRole: 'admin',
      payload: {}
    })).toThrow('INVALID_EVENT_AGGREGATE');
  });

  it('rejects a delegate_settled event without the required money fields', () => {
    expect(() => validateEventParams({
      garageId: 'g1',
      aggregateType: 'delegate',
      aggregateId: 'd1',
      eventType: 'delegate_settled',
      actorUid: 'u1',
      actorRole: 'admin',
      payload: { delegateId: 'd1', settlementId: 's1', settledAt: '2026-12-30T00:00:00.000Z' }
    })).toThrow('INVALID_DELEGATE_SETTLEMENT_PAYLOAD');
  });
});

describe('insertDomainEventD1 redaction', () => {
  it('stores only the redacted payload in the events ledger', async () => {
    const db = createTestD1();
    const event = await insertDomainEventD1(db, {
      garageId: 'g1',
      aggregateType: 'garage',
      aggregateId: 'g1',
      eventType: 'package_activated',
      actorUid: 'u1',
      actorRole: 'admin',
      payload: { packageId: 'p1', days: 30, priceEgp: 100, pinHash: 'secret-hash', accessToken: 'tok' }
    });
    expect(event.payload).toEqual({ packageId: 'p1', days: 30, priceEgp: 100 });
    const stored = await db.prepare('SELECT payloadJson FROM events WHERE eventId = ?')
      .bind(event.eventId)
      .first('payloadJson');
    expect(JSON.parse(stored as unknown as string)).toEqual({ packageId: 'p1', days: 30, priceEgp: 100 });
  });
});
