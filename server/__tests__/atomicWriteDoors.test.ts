import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertSubscriber } from '../db/repos/subscribers';
import { insertDelegate } from '../db/repos/delegates';
import { idempotencyRecordId } from '../db/repos/idempotency';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import {
  addSubscriberDoor,
  deleteSubscriberDoor,
  renewSubscriberDoor,
  updateSubscriberDoor,
} from '../db/writePort/subscriberWrites';
import { createGarageDoor, type CreateGarageDoorArgs } from '../db/writePort/garageCreateWrites';
import {
  createDelegateDoor,
  deleteDelegateDoor,
  incrementAdminSummaryDelta,
  updateDelegateDoor,
  type CreateDelegateArgs,
} from '../db/writePort/delegateWrites';
import { computeLookupHash } from '../pinCrypto';
import { validatePlate as validateSubscriberPlate } from '../validation';

const { plateNumber: PLATE_NUMBER, plateRaw: PLATE_RAW } = validateSubscriberPlate('أ ب ج 1234');
const SUBSCRIBER_ID = 'plate_test';
const DATES = { startDate: '2026-12-01', endDate: '2026-12-31' };

async function count(db: ReturnType<typeof createTestD1>, table: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
  return Number(row?.n ?? 0);
}

function subscriberArgs(idempotencyKey?: string) {
  return {
    garageId: 'g1',
    subscriberId: SUBSCRIBER_ID,
    subscriberFields: { ownerName: 'سامي' },
    plateNumber: PLATE_NUMBER,
    plateRaw: PLATE_RAW,
    dates: DATES,
    actorUid: 'admin',
    actorRole: 'admin',
    ...(idempotencyKey ? { idempotencyKey } : {})
  };
}

function garageArgs(idempotencyKey: string): CreateGarageDoorArgs {
  return {
    name: 'جراج التسوية',
    phone: '01000000001',
    hourlyRate: 10,
    overnightRate: 0,
    pin: '55667',
    callerRole: 'admin',
    callerUid: 'admin',
    callerName: 'Admin',
    delegateEntityId: null,
    idempotencyKey
  };
}

function delegateArgs(idempotencyKey: string): CreateDelegateArgs {
  return {
    name: 'مندوب جديد',
    phone: '01000000002',
    pin: '55667',
    actorUid: 'admin',
    idempotencyKey
  };
}

describe('atomic write doors', () => {
  it('rolls back subscriber add on a late event failure and replays the retry', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: 'g1', name: 'Garage' });
    await db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'forced'); END;");
    const key = '11111111-1111-4111-8111-111111111111';
    await expect(addSubscriberDoor(db, subscriberArgs(key))).rejects.toThrow('forced');
    expect(await count(db, 'subscribers')).toBe(0);
    expect(await count(db, 'events')).toBe(0);
    expect(await count(db, 'idempotency_records')).toBe(0);

    await db.exec('DROP TRIGGER fail_event');
    expect((await addSubscriberDoor(db, subscriberArgs(key))).status).toBe('added');
    const replay = await addSubscriberDoor(db, subscriberArgs(key));
    expect(replay).toEqual({ status: 'duplicate', cachedResult: { id: SUBSCRIBER_ID } });
    expect(await count(db, 'subscribers')).toBe(1);
    expect(await count(db, 'events')).toBe(1);
  });

  it('handles concurrent same-key adds and fails closed on incomplete claims', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: 'g1', name: 'Garage' });
    const key = '22222222-2222-4222-8222-222222222222';
    const results = await Promise.all([
      addSubscriberDoor(db, subscriberArgs(key)),
      addSubscriberDoor(db, subscriberArgs(key))
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['added', 'duplicate']);
    expect(await count(db, 'subscribers')).toBe(1);
    expect(await count(db, 'events')).toBe(1);

    const other = createTestD1();
    await insertGarage(other, { id: 'g1', name: 'Garage' });
    const incompleteKey = '33333333-3333-4333-8333-333333333333';
    const endpoint = '/api/subscribers/add';
    const id = idempotencyRecordId(incompleteKey, endpoint, 'admin');
    await other.prepare(
      'INSERT INTO idempotency_records (id, resultJson, endpoint, actorUid, requestFingerprint, createdAt, expiresAt) VALUES (?, NULL, ?, ?, NULL, ?, ?)'
    ).bind(id, endpoint, 'admin', Date.now(), Date.now() + 60_000).run();
    expect(await addSubscriberDoor(other, subscriberArgs(incompleteKey))).toEqual({ status: 'reuse-error' });
    expect(await count(other, 'subscribers')).toBe(0);
  });

  it('commits renew, update, and delete with their events and cached results', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: 'g1', name: 'Garage' });
    await insertSubscriber(db, {
      garageId: 'g1', id: SUBSCRIBER_ID, plateNumber: PLATE_NUMBER, plateNumberRaw: PLATE_RAW,
      startDate: '2026-11-01', endDate: '2026-11-30', createdAt: 1, updatedAt: 1,
      extra: { ownerName: 'old' }
    });
    const base = { garageId: 'g1', subscriberId: SUBSCRIBER_ID, actorUid: 'admin', actorRole: 'admin' };
    const renewKey = '44444444-4444-4444-8444-444444444444';
    const updateKey = '55555555-5555-4555-8555-555555555555';
    const deleteKey = '66666666-6666-4666-8666-666666666666';
    expect((await renewSubscriberDoor(db, { ...base, dates: DATES, idempotencyKey: renewKey })).status).toBe('renewed');
    expect((await renewSubscriberDoor(db, { ...base, dates: DATES, idempotencyKey: renewKey })).status).toBe('duplicate');
    expect((await updateSubscriberDoor(db, { ...base, subscriberData: { ownerName: 'new' }, idempotencyKey: updateKey })).status).toBe('updated');
    expect((await updateSubscriberDoor(db, { ...base, subscriberData: { ownerName: 'new' }, idempotencyKey: updateKey })).status).toBe('duplicate');
    expect((await deleteSubscriberDoor(db, { ...base, idempotencyKey: deleteKey })).status).toBe('deleted');
    expect((await deleteSubscriberDoor(db, { ...base, idempotencyKey: deleteKey })).status).toBe('duplicate');
    expect(await count(db, 'subscribers')).toBe(0);
    expect(await count(db, 'events')).toBe(3);
    expect(await count(db, 'idempotency_records')).toBe(3);
  });

  it('rolls back garage creation on a late activity failure', async () => {
    const db = createTestD1();
    await db.exec("CREATE TRIGGER fail_activity BEFORE INSERT ON activity_logs BEGIN SELECT RAISE(ABORT, 'forced'); END;");
    const key = '77777777-7777-4777-8777-777777777777';
    await expect(createGarageDoor(db, garageArgs(key))).rejects.toThrow('forced');
    for (const table of ['garages', 'private_pins', 'pin_reservations', 'maintained_summary', 'admin_summary', 'activity_logs', 'idempotency_records']) {
      expect(await count(db, table)).toBe(0);
    }

    await db.exec('DROP TRIGGER fail_activity');
    expect((await createGarageDoor(db, garageArgs(key))).status).toBe('created');
    expect((await createGarageDoor(db, garageArgs(key))).status).toBe('duplicate');
    expect(await count(db, 'garages')).toBe(1);
    expect(await count(db, 'private_pins')).toBe(1);
    expect(await count(db, 'activity_logs')).toBe(1);
  });

  it('rolls back delegate creation on a late summary failure', async () => {
    const db = createTestD1();
    await db.exec("CREATE TRIGGER fail_summary BEFORE INSERT ON admin_summary BEGIN SELECT RAISE(ABORT, 'forced'); END;");
    const key = '88888888-8888-4888-8888-888888888888';
    await expect(createDelegateDoor(db, delegateArgs(key))).rejects.toThrow('forced');
    for (const table of ['delegates', 'private_pins', 'pin_reservations', 'admin_summary', 'idempotency_records']) {
      expect(await count(db, table)).toBe(0);
    }

    await db.exec('DROP TRIGGER fail_summary');
    expect((await createDelegateDoor(db, delegateArgs(key))).status).toBe('created');
    expect((await createDelegateDoor(db, delegateArgs(key))).status).toBe('duplicate');
    expect(await count(db, 'delegates')).toBe(1);
    expect(await count(db, 'private_pins')).toBe(1);
  });

  it('rolls back delegate PIN rotation when the delegate update fails', async () => {
    const db = createTestD1();
    await insertDelegate(db, { id: 'del-1', name: 'Delegate', phone: '01000000003', createdAt: 1, updatedAt: 1 });
    await saveEntityPinD1(db, 'delegates', 'del-1', '11122');
    await db.exec("CREATE TRIGGER fail_delegate_update BEFORE UPDATE ON delegates BEGIN SELECT RAISE(ABORT, 'forced'); END;");
    await expect(updateDelegateDoor(db, { id: 'del-1', pin: '99887' })).rejects.toThrow('forced');
    const oldPin = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind('del-1').first();
    expect(oldPin?.pinLookupHash).toBe(computeLookupHash('11122'));
    expect(await count(db, 'pin_reservations')).toBe(1);

    await db.exec('DROP TRIGGER fail_delegate_update');
    expect((await updateDelegateDoor(db, { id: 'del-1', pin: '99887' })).status).toBe('updated');
    const newPin = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind('del-1').first();
    expect(newPin?.pinLookupHash).toBe(computeLookupHash('99887'));
  });

  it('rolls back delegate deletion when the summary update fails', async () => {
    const db = createTestD1();
    await insertDelegate(db, { id: 'del-1', name: 'Delegate', phone: '01000000003', createdAt: 1, updatedAt: 1 });
    await saveEntityPinD1(db, 'delegates', 'del-1', '11122');
    await incrementAdminSummaryDelta(db, { totalDelegates: 1 });
    await db.exec("CREATE TRIGGER fail_summary_update BEFORE UPDATE ON admin_summary BEGIN SELECT RAISE(ABORT, 'forced'); END;");
    await expect(deleteDelegateDoor(db, 'del-1')).rejects.toThrow('forced');
    expect(await count(db, 'delegates')).toBe(1);
    expect(await count(db, 'private_pins')).toBe(1);
    expect(await count(db, 'retired_pins')).toBe(0);

    await db.exec('DROP TRIGGER fail_summary_update');
    expect((await deleteDelegateDoor(db, 'del-1')).status).toBe('deleted');
    expect(await count(db, 'delegates')).toBe(0);
    expect(await count(db, 'private_pins')).toBe(0);
    expect(await count(db, 'retired_pins')).toBe(1);
  });
});
