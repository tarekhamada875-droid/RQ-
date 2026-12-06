import { handleFirestoreError, OperationType } from '../utils/serviceErrors';
import { getDeviceSessionUser } from './deviceSession';
import { apiCall } from '../api/apiCall';
import { listenerTracker } from '../utils/listenerTracker';
import type { SystemConfig } from '../types';

const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  adminColor: '#FF7000'
};

const configListeners = new Set<(config: SystemConfig | null) => void>();

const getSystemConfig = async (): Promise<SystemConfig | null> => {
  if (!getDeviceSessionUser()) return null;

  try {
    // PERF (owner debug audit 2026-11-17, finding F7): this read fires on every
    // rq-session-ready event and every settings-view mount (10x in one 18-min
    // session, always the same ~100 bytes). 60s SWR cache makes re-entries
    // instant; the update POST below clears the cache so writes stay fresh.
    const res = await apiCall<{ config?: SystemConfig }>('/api/system-config', { cacheTtlMs: 60_000 });
    return res?.config || null;
  } catch (error) {
    console.error('Error fetching system config:', error);
    return null;
  }
};

export type SystemConfigCacheSyncStatus = 'ok' | 'failed' | 'not_configured';

export const adminSystemConfigService = {
  getSystemConfig,
  subscribeToSystemConfig: (callback: (config: SystemConfig | null) => void) => {
    const trackerUnsub = listenerTracker.register('system_config_worker_api');
    configListeners.add(callback);

    const refresh = () => {
      void getSystemConfig().then((apiConfig) => {
        if (configListeners.has(callback)) callback(apiConfig || DEFAULT_SYSTEM_CONFIG);
      });
    };

    if (typeof window !== 'undefined') window.addEventListener('rq-session-ready', refresh);
    refresh();

    return () => {
      configListeners.delete(callback);
      if (typeof window !== 'undefined') window.removeEventListener('rq-session-ready', refresh);
      trackerUnsub();
    };
  },

  // Phase 3 (owner connected-audit plan): the Worker returns a `cacheSync`
  // flag on every save — the save itself never fails because of a failed
  // cache bump, but a failed bump means every Cloudflare colo keeps serving
  // its 30-day cached copy until TTL. That outcome MUST reach the admin UI
  // (amber warning + manual-sync guidance), never be swallowed here.
  updateSystemConfig: async (config: Partial<SystemConfig>): Promise<SystemConfigCacheSyncStatus> => {
    try {
      const data = await apiCall<{ success?: boolean; cacheSync?: SystemConfigCacheSyncStatus }>('/api/admin/update-system-config', {
        method: 'POST',
        body: config
      });
      const updatedConfig = await getSystemConfig();
      if (updatedConfig) {
        configListeners.forEach((listener) => listener(updatedConfig));
      }
      return data?.cacheSync === 'ok' || data?.cacheSync === 'not_configured' ? data.cacheSync : 'failed';
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'system_config/global');
      throw error;
    }
  },
};
