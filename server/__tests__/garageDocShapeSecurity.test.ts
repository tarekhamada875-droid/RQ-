import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { updateGarageDoor } from '../db/writePort/garageUpdateWrites';

describe('garage document reserved fields', () => {
  it('does not let extraJson bypass the deletion fence', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: 'g1', name: 'Garage One' });
    await db.prepare('UPDATE garages SET isDeleting = 1, extraJson = ? WHERE id = ?')
      .bind(JSON.stringify({ id: 'evil', isDeleting: false }), 'g1').run();

    const outcome = await updateGarageDoor(db, {
      garageId: 'g1',
      updates: { name: 'Updated Garage' },
      isRateChangeRequest: false,
      actorUid: 'admin-1',
      markSummaryStale: false,
    });

    expect(outcome).toEqual({ status: 'deletion-in-progress' });
    expect(await db.prepare('SELECT name, isDeleting FROM garages WHERE id = ?').bind('g1').first()).toMatchObject({
      name: 'Garage One',
      isDeleting: 1,
    });
  });
});
