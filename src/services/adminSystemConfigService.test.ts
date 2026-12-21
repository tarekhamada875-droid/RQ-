import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { ApiError } from '../api/apiClient';

const { apiCallMock } = vi.hoisted(() => ({
  apiCallMock: vi.fn(),
}));

vi.mock('../api/apiCall', () => ({ apiCall: apiCallMock }));
vi.mock('./deviceSession', () => ({
  getDeviceSessionUser: () => ({ uid: 'test-user' }),
}));

import { adminSystemConfigService } from './adminSystemConfigService';

describe('adminSystemConfigService Worker-backed subscription', () => {
  beforeEach(() => {
    apiCallMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refreshes after the authenticated Worker session becomes ready', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    apiCallMock
      .mockRejectedValueOnce(new Error('session not active yet'))
      .mockResolvedValueOnce({
        success: true,
        config: {
          adminColor: '#223344'
        }
      });

    const onConfig = vi.fn();
    const unsubscribe = adminSystemConfigService.subscribeToSystemConfig(onConfig);

    await waitFor(() => expect(onConfig).toHaveBeenCalledWith({
      adminColor: '#16A34A'
    }));

    window.dispatchEvent(new Event('rq-session-ready'));
    await waitFor(() => expect(onConfig).toHaveBeenCalledWith({
      adminColor: '#223344'
    }));
    expect(apiCallMock).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});

describe('adminSystemConfigService updateSystemConfig', () => {
  beforeEach(() => {
    apiCallMock.mockReset();
  });

  it('refreshes the config after a confirmed save', async () => {
    apiCallMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true, config: { paymentWalletNumber: '01011112222', supportPhone: '01033334444' } });

    await adminSystemConfigService.updateSystemConfig({ paymentWalletNumber: '01011112222', supportPhone: '01033334444' });

    expect(apiCallMock).toHaveBeenCalledTimes(2);
    expect(apiCallMock.mock.calls[0][0]).toBe('/api/admin/update-system-config');
    expect(apiCallMock.mock.calls[1][0]).toBe('/api/system-config');
  });

  it('does not fail a confirmed save when the refresh fails', async () => {
    apiCallMock
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error('refresh failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(adminSystemConfigService.updateSystemConfig({ supportPhone: '01033334444' })).resolves.toBeUndefined();
  });

  it('preserves the original API error for the settings screen', async () => {
    const error = new ApiError('Invalid supportPhone', { code: 'INVALID_SUPPORT_PHONE', status: 400 });
    apiCallMock.mockRejectedValueOnce(error);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(adminSystemConfigService.updateSystemConfig({ supportPhone: 'bad' })).rejects.toBe(error);
    expect(apiCallMock).toHaveBeenCalledTimes(1);
  });
});
