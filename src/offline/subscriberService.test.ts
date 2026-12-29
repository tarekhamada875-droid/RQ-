import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { createLocalSubscriberService } from './subscriberService';
import type { NotebookGarageProfile, NotebookStorage } from './types';

const garageId = 'garage-1';
const input = {
  plateNumber: 'ABC 123',
  ownerName: 'Owner',
  phone: '01000000000',
  startDate: '2026-12-01',
  endDate: '2026-12-31',
};

describe('local subscriber service', () => {
  let storage: NotebookStorage;
  let service: ReturnType<typeof createLocalSubscriberService>;

  beforeEach(async () => {
    storage = createMemoryNotebookStorage();
    service = createLocalSubscriberService(() => Promise.resolve(storage));
    const profile: NotebookGarageProfile = {
      exists: true,
      isDeleting: false,
      isLocked: false,
      isSuspended: false,
      hourlyRate: 20,
      overnightRate: 100,
      lastTransactionDate: null,
      totalRevenue: 0,
      totalVehiclesOut: 0,
      packageEndsAt: Date.now() - 1000,
      subscribersSyncedAt: null,
    };
    await storage.putGarageProfile(profile);
  });

  it('adds and lists a subscriber while the RQ package is expired', async () => {
    const id = await service.add(garageId, input);

    expect(id).toBeTruthy();
    expect(await service.list(garageId)).toEqual([
      expect.objectContaining({
        id,
        garageId,
        plateNumber: 'ABC 123',
        plateNumberRaw: 'ABC123',
        ownerName: 'Owner',
        phone: '01000000000',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
      }),
    ]);
  });

  it('rejects a duplicate plate in the same garage', async () => {
    await service.add(garageId, input);

    await expect(service.add(garageId, input)).rejects.toThrow('SUBSCRIBER_ALREADY_EXISTS');
  });

  it('renews dates while the RQ package is expired', async () => {
    const id = await service.add(garageId, input);

    await service.renew(garageId, id, { startDate: '2027-01-01', endDate: '2027-01-31' });

    expect(await service.list(garageId)).toEqual([
      expect.objectContaining({ startDate: '2027-01-01', endDate: '2027-01-31' }),
    ]);
  });

  it('updates owner details without changing the plate', async () => {
    const id = await service.add(garageId, input);

    await service.update(garageId, id, { ...input, ownerName: 'Updated Owner' });

    expect(await service.list(garageId)).toEqual([
      expect.objectContaining({ plateNumberRaw: 'ABC123', ownerName: 'Updated Owner' }),
    ]);
    await expect(service.update(garageId, id, { ...input, plateNumber: 'XYZ 999' }))
      .rejects.toThrow('SUBSCRIBER_PLATE_IMMUTABLE');
  });

  it('deletes a local subscriber', async () => {
    const id = await service.add(garageId, input);

    await service.delete(garageId, id);

    expect(await service.list(garageId)).toEqual([]);
  });

  it('assigns a legacy-only notebook to the current garage once', async () => {
    await storage.replaceSubscribers([{
      id: 'legacy-subscriber',
      plateNumber: 'OLD 1',
      plateNumberRaw: 'OLD1',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    }]);

    expect(await service.list(garageId)).toEqual([
      expect.objectContaining({ id: 'legacy-subscriber', garageId }),
    ]);
    expect(await service.list('garage-2')).toEqual([]);
  });

  it('does not list or mutate another garage subscriber', async () => {
    const id = await service.add(garageId, input);

    expect(await service.list('garage-2')).toEqual([]);
    await expect(service.renew('garage-2', id, { startDate: '2027-01-01', endDate: '2027-01-31' }))
      .rejects.toThrow('SUBSCRIBER_NOT_FOUND');
    expect(await service.list(garageId)).toHaveLength(1);
  });
});
