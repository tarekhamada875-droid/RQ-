import type { NotebookStorage, NotebookSubscriber } from './types';

export async function listSubscribersForGarage(
  storage: NotebookStorage,
  garageId: string,
): Promise<NotebookSubscriber[]> {
  const subscribers = await storage.listSubscribers();
  const hasGarageScopedRecords = subscribers.some((subscriber) => Boolean(subscriber.garageId));
  if (!hasGarageScopedRecords && subscribers.some((subscriber) => !subscriber.garageId)) {
    const migrated = subscribers.map((subscriber) => ({ ...subscriber, garageId }));
    await storage.replaceSubscribers(migrated);
    return migrated;
  }
  return subscribers.filter((subscriber) => subscriber.garageId === garageId);
}
