/**
 * In-memory notebook storage — the reference implementation of the storage
 * contract. Used by the engine tests, and as a last-resort fallback if
 * IndexedDB is unavailable (private-mode browsers). Data lives only as long
 * as the page does in that case — same as the app losing its notebook, the
 * accepted lost-phone rule applies.
 */

import type {
  ChipBoxState,
  NotebookCarRecord,
  NotebookGarageProfile,
  NotebookStorage,
  NotebookSubscriber
} from './types';

export function createMemoryNotebookStorage(): NotebookStorage {
  let profile: NotebookGarageProfile | null = null;
  const cars = new Map<string, NotebookCarRecord>();
  let subscribers: NotebookSubscriber[] = [];
  let box: ChipBoxState | null = null;

  return {
    async getGarageProfile() {
      return profile;
    },
    async putGarageProfile(next) {
      profile = { ...next };
    },
    async getCar(plateRaw) {
      return cars.get(plateRaw) ?? null;
    },
    async putCar(car) {
      cars.set(car.plateNumberRaw, { ...car });
    },
    async deleteCar(plateRaw) {
      cars.delete(plateRaw);
    },
    async listCarsInside() {
      return [...cars.values()].filter((car) => car.status === 'inside');
    },
    async listCars() {
      return [...cars.values()].map((car) => ({ ...car }));
    },
    async listSubscribers() {
      return subscribers.map((subscriber) => ({ ...subscriber }));
    },
    async replaceSubscribers(next) {
      subscribers = next.map((subscriber) => ({ ...subscriber }));
    },
    async getBox() {
      return box ? { ...box, burnedSeqs: [...box.burnedSeqs], burnedPlates: { ...box.burnedPlates } } : null;
    },
    async putBox(next) {
      box = { ...next, burnedSeqs: [...next.burnedSeqs], burnedPlates: { ...next.burnedPlates } };
    },
    async clearBox() {
      box = null;
    }
  };
}
