import { OperationType } from '../utils/serviceErrors';
import { getDeviceSessionUser } from './deviceSession';
import { apiCall } from '../api/apiCall';
import { DEFAULT_ACCENT_COLOR } from '../../shared/domain/theme';
import { listenerTracker } from '../utils/listenerTracker';
import type { SystemConfig } from '../types';

const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  adminColor: DEFAULT_ACCENT_COLOR
};

const configListeners = new Set<(config: SystemConfig | null) => void>();

const getSystemConfig = async (): Promise<SystemConfig | null> => {
  if (!getDeviceSessionUser()) return null;

  try {
    const res = await apiCall<{ config?: SystemConfig }>('/api/system-config', { cacheTtlMs: 60_000 });
    return res?.config || null;
  } catch (error) {
    console.error('Error fetching system config:', error);
    return null;
  }
};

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

  // The Worker auto-bumps the edge-cache version on every successful save;
  // a failed bump only means colos self-warm on next read. The manual
  // "sync now" button + its `cacheSync` response flag were removed
  // (chat 2026-12-16) — the auto-bump is the single reliability mechanism.
  updateSystemConfig: async (config: Partial<SystemConfig>): Promise<void> => {
    try {
      await apiCall<{ success?: boolean }>('/api/admin/update-system-config', {
        method: 'POST',
        body: config
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('Service Operation Error:', {
        error: errorMessage,
        operationType: OperationType.UPDATE,
        path: 'system_config/global'
      });
      throw error;
    }

    const updatedConfig = await getSystemConfig();
    if (updatedConfig) {
      configListeners.forEach((listener) => {
        try {
          listener(updatedConfig);
        } catch (listenerError) {
          console.error('Error refreshing system config listeners:', listenerError);
        }
      });
    }
  },
};
