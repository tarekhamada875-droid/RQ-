import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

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
      adminColor: '#FF7000'
    }));

    window.dispatchEvent(new Event('rq-session-ready'));
    await waitFor(() => expect(onConfig).toHaveBeenCalledWith({
      adminColor: '#223344'
    }));
    expect(apiCallMock).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});
