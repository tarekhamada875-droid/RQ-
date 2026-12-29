import {
  decideSubscriberAdd,
  decideSubscriberDelete,
  decideSubscriberRenew,
  decideSubscriberUpdate,
} from '../../shared/domain/subscriberLifecycle';
import type { SubscriberDates, SubscriberState } from '../../shared/domain/subscriberLifecycle';
import type { Subscriber } from '../types';
import { getRawPlate } from '../utils/plates';
import { notifyNotebookChanged } from './notebookEvents';
import { getNotebook } from './notebookInstance';
import { listSubscribersForGarage } from './subscriberScope';
import type { NotebookStorage, NotebookSubscriber } from './types';

export interface LocalSubscriberInput {
  readonly plateNumber: string;
  readonly ownerName: string;
  readonly phone: string;
  readonly startDate?: string;
  readonly endDate?: string;
}

const ERROR_MESSAGES: Record<string, string> = {
  SUBSCRIBER_ALREADY_EXISTS: 'هذا المشترك مسجل بالفعل',
  SUBSCRIBER_NOT_FOUND: 'المشترك غير موجود',
  INVALID_SUBSCRIBER_DATE_RANGE: 'تواريخ الاشتراك غير صحيحة',
  SUBSCRIBER_PLATE_IMMUTABLE: 'لا يمكن تعديل رقم لوحة المشترك بعد إنشائه',
  INVALID_PLATE: 'رقم اللوحة غير صالح',
  INVALID_SUBSCRIBER_DETAILS: 'كمّل بيانات المشترك الأول',
};

export function localSubscriberErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  return ERROR_MESSAGES[code] ?? 'حدث خطأ أثناء حفظ المشترك';
}

function subscriberState(subscriber: NotebookSubscriber): SubscriberState {
  return {
    plateNumber: subscriber.plateNumber,
    plateNumberRaw: subscriber.plateNumberRaw,
    startDate: subscriber.startDate,
    endDate: subscriber.endDate,
    ownerName: subscriber.ownerName ?? subscriber.name,
    phone: subscriber.phone,
  };
}

function subscriberView(subscriber: NotebookSubscriber, garageId: string): Subscriber {
  return {
    id: subscriber.id,
    plateNumber: subscriber.plateNumber,
    plateNumberRaw: subscriber.plateNumberRaw,
    ownerName: subscriber.ownerName ?? subscriber.name ?? '',
    phone: subscriber.phone ?? '',
    startDate: subscriber.startDate,
    endDate: subscriber.endDate,
    garageId,
    createdAt: subscriber.createdAt ?? 0,
  };
}

function newSubscriberId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `plate_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `plate_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function normalizedPlate(input: LocalSubscriberInput): { plateNumber: string; plateNumberRaw: string } {
  const plateNumber = input.plateNumber.trim();
  const plateNumberRaw = getRawPlate(plateNumber);
  if (!plateNumber || !plateNumberRaw) throw new Error('INVALID_PLATE');
  return { plateNumber, plateNumberRaw };
}

function requiredDetails(input: LocalSubscriberInput): { ownerName: string; phone: string } {
  const ownerName = input.ownerName.trim();
  const phone = input.phone.trim();
  if (!ownerName || !phone) throw new Error('INVALID_SUBSCRIBER_DETAILS');
  return { ownerName, phone };
}

async function findById(storage: NotebookStorage, id: string, garageId: string): Promise<NotebookSubscriber | null> {
  const subscribers = await listSubscribersForGarage(storage, garageId);
  return subscribers.find((subscriber) => subscriber.id === id) ?? null;
}

async function requireSubscriber(storage: NotebookStorage, id: string, garageId: string): Promise<NotebookSubscriber> {
  const subscriber = await findById(storage, id, garageId);
  if (!subscriber) throw new Error('SUBSCRIBER_NOT_FOUND');
  return subscriber;
}

export function createLocalSubscriberService(getStorage: () => Promise<NotebookStorage> = getNotebook) {
  return {
    async list(garageId: string): Promise<Subscriber[]> {
      const storage = await getStorage();
      const subscribers = await listSubscribersForGarage(storage, garageId);
      return subscribers
        .map((subscriber) => subscriberView(subscriber, garageId))
        .sort((a, b) => {
          const createdDifference = Number(b.createdAt) - Number(a.createdAt);
          return createdDifference || b.id.localeCompare(a.id);
        });
    },

    async add(garageId: string, input: LocalSubscriberInput): Promise<string> {
      const storage = await getStorage();
      const { plateNumber, plateNumberRaw } = normalizedPlate(input);
      const { ownerName, phone } = requiredDetails(input);
      if (!input.startDate || !input.endDate) throw new Error('INVALID_SUBSCRIBER_DATE_RANGE');
      const dates: SubscriberDates = { startDate: input.startDate, endDate: input.endDate };
      const subscribers = await listSubscribersForGarage(storage, garageId);
      const existing = subscribers.find(
        (subscriber) => subscriber.plateNumberRaw === plateNumberRaw || subscriber.plateNumber === plateNumber,
      );
      const decision = decideSubscriberAdd(existing ? subscriberState(existing) : null, {
        ...dates,
        plateNumber,
        plateNumberRaw,
        ownerName,
        phone,
      });
      if (!decision.ok) throw new Error(decision.error);

      const id = newSubscriberId();
      await storage.putSubscriber({
        id,
        plateNumber,
        plateNumberRaw,
        ownerName,
        phone,
        garageId,
        name: ownerName,
        createdAt: Date.now(),
        ...dates,
      });
      notifyNotebookChanged();
      return id;
    },

    async renew(garageId: string, subscriberId: string, dates: SubscriberDates): Promise<void> {
      const storage = await getStorage();
      const subscriber = await requireSubscriber(storage, subscriberId, garageId);
      const decision = decideSubscriberRenew(subscriberState(subscriber), dates);
      if (!decision.ok) throw new Error(decision.error);
      await storage.putSubscriber({
        ...subscriber,
        startDate: decision.value.state?.startDate ?? dates.startDate,
        endDate: decision.value.state?.endDate ?? dates.endDate,
      });
      notifyNotebookChanged();
    },

    async update(garageId: string, subscriberId: string, input: LocalSubscriberInput): Promise<void> {
      const storage = await getStorage();
      const subscriber = await requireSubscriber(storage, subscriberId, garageId);
      const { ownerName, phone } = requiredDetails(input);
      const plateNumber = input.plateNumber ? input.plateNumber.trim() : undefined;
      const plateNumberRaw = input.plateNumber ? getRawPlate(plateNumber) : undefined;
      const decision = decideSubscriberUpdate(subscriberState(subscriber), {
        plateNumber,
        plateNumberRaw,
        ownerName,
        phone,
        startDate: subscriber.startDate,
        endDate: subscriber.endDate,
      });
      if (!decision.ok) throw new Error(decision.error);
      await storage.putSubscriber({
        ...subscriber,
        ownerName,
        phone,
        name: ownerName,
      });
      notifyNotebookChanged();
    },

    async delete(garageId: string, subscriberId: string): Promise<void> {
      const storage = await getStorage();
      const subscriber = await requireSubscriber(storage, subscriberId, garageId);
      const decision = decideSubscriberDelete(subscriberState(subscriber));
      if (!decision.ok) throw new Error(decision.error);
      await storage.deleteSubscriberById(subscriberId);
      notifyNotebookChanged();
    },
  };
}

export const localSubscriberService = createLocalSubscriberService();
