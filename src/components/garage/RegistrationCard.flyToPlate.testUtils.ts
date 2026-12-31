import { afterEach, beforeEach, vi } from 'vitest';
import { seedNotebook } from './RegistrationCard.testUtils';

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  await seedNotebook();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

export const getSlot = (key: string) => document.querySelector(`[data-slot="${key}"]`) as HTMLElement | null;
