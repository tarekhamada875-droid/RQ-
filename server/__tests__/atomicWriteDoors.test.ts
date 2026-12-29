import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { createGarageDoor, type CreateGarageDoorArgs } from '../db/writePort/garageCreateWrites';
import {
  createDelegateDoor,
  deleteDelegateDoor,
  incrementAdminSummaryDelta,
  updateDelegateDoor,
  type CreateDelegateArgs,
} from '../db/writePort/delegateWrites';
import { computeLookupHash } from '../pinCrypto';


async function count(db: ReturnType<typeof createTestD1>, table: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
  return Number(row?.n ?? 0);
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
