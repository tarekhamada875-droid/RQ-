import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../testD1';
import * as idempotency from './idempotency';

const NOW = 1_700_000_000_000;

describe('idempotency claim races', () => {
  it('fails closed when a lost claim leaves no row to classify', async () => {
    const db = createTestD1();
    const args = {
      idempotencyKey: 'lost-race',
      endpoint: '/api/admin/activate-package',
      actorUid: 'admin-1',
      requestFingerprint: 'fp-1'
    };
    const id = idempotency.idempotencyRecordId(args.idempotencyKey, args.endpoint, args.actorUid);
    await idempotency.claimIdempotencyRecord(db, args, NOW);
    await idempotency.saveIdempotencyResult(db, id, { ok: true });

    const originalPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      if (!sql.includes('INSERT INTO idempotency_records')) return originalPrepare(sql);
      return {
        bind: () => ({
          run: async () => {
            await originalPrepare('DELETE FROM idempotency_records WHERE id = ?').bind(id).run();
            return { success: true, meta: { changes: 0 } };
          }
        })
      };
    };

    const result = await idempotency.claimIdempotencyRecord(db, args, NOW + 1000);

    expect(result).toEqual({ status: 'reuse-error' });
    expect(await idempotency.getIdempotencyRecord(db, id)).toBeNull();
  });
});
