import { ComponentType, LazyExoticComponent, lazy } from 'react';
import { CHUNK_RELOAD_RETRY_FLAG } from './storageKeys';

type LazyComponentOf<T> = T extends ComponentType<infer P> ? LazyExoticComponent<ComponentType<P>> : never;

// Loads a lazy component, reloading once when a chunk fails to fetch.
export function lazyWithRetry<T>(
  componentImport: () => Promise<{ default: T }>
): LazyComponentOf<T> {
  const loader = async (): Promise<{ default: ComponentType<object> }> => {
    const isRefreshed = sessionStorage.getItem(CHUNK_RELOAD_RETRY_FLAG) === 'true';

    try {
      const component = await componentImport();
      sessionStorage.removeItem(CHUNK_RELOAD_RETRY_FLAG);
      return component as unknown as { default: ComponentType<object> };
    } catch (error: unknown) {
      const message = (error as { message?: string } | null | undefined)?.message ?? '';
      const isChunkError =
        message.includes('dynamically imported module') ||
        message.includes('Failed to fetch') ||
        message.includes('Loading chunk') ||
        message.includes('Importing a module script failed');

      if (isChunkError && !isRefreshed) {
        sessionStorage.setItem(CHUNK_RELOAD_RETRY_FLAG, 'true');
        window.location.reload();
        // Return a pending promise while the page reloads
        return new Promise<{ default: ComponentType<object> }>(() => {});
      }
      throw error;
    }
  };

  return lazy(loader) as unknown as LazyComponentOf<T>;
}
