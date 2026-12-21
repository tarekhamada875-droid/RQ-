/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminNumbersSettingsView } from './AdminNumbersSettingsView';
import { adminSystemConfigService } from '../../services/adminSystemConfigService';
import { ApiError } from '../../api/apiClient';

const mockConfig = vi.hoisted(() => ({
  current: null as null | { paymentWalletNumber?: string; supportPhone?: string },
}));
const showToast = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSystemConfig', () => ({
  useSystemConfig: () => mockConfig.current,
}));

vi.mock('../../hooks/toast', () => ({
  useToast: () => ({ showToast }),
}));

vi.mock('../../services/adminSystemConfigService', () => ({
  adminSystemConfigService: {
    updateSystemConfig: vi.fn(),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
  vi.mocked(adminSystemConfigService.updateSystemConfig).mockResolvedValue(undefined);
});

describe('AdminNumbersSettingsView', () => {
  it('prefills both numbers and returns to settings', () => {
    const onCancel = vi.fn();
    render(<AdminNumbersSettingsView onCancel={onCancel} />);

    expect(screen.getByLabelText('رقم المحفظة')).toHaveValue('01009876543');
    expect(screen.getByLabelText('رقم هاتف الأدمن')).toHaveValue('01055556666');
    fireEvent.click(screen.getByRole('button', { name: 'الرجوع' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows success only after the server confirms the save', async () => {
    let resolveSave!: () => void;
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockImplementation(
      () => new Promise<void>((resolve) => { resolveSave = resolve; }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('رقم المحفظة'), { target: { value: ' 01011112222 ' } });
    fireEvent.change(screen.getByLabelText('رقم هاتف الأدمن'), { target: { value: ' 01033334444 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ الأرقام' }));

    expect(adminSystemConfigService.updateSystemConfig).toHaveBeenCalledWith({
      paymentWalletNumber: '01011112222',
      supportPhone: '01033334444',
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    await act(async () => { resolveSave(); });
    expect(await screen.findByRole('status')).toHaveTextContent('تم حفظ الأرقام بنجاح.');
    expect(showToast).toHaveBeenCalledWith('تم حفظ الأرقام بنجاح.', 'success');
  });

  it('shows a specific validation error without showing success', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('Invalid supportPhone', { code: 'INVALID_SUPPORT_PHONE', status: 400 }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ الأرقام' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('رقم هاتف الأدمن غير صالح.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('رقم هاتف الأدمن غير صالح.', 'error');
  });

  it('shows a network error with retry instructions', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('offline', { code: 'NETWORK_ERROR', status: 0 }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ الأرقام' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('تعذر الاتصال بالخادم. تحقق من اتصالك بالإنترنت.');
  });

  it('includes the tracking reference for server failures', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('server error', { code: 'INTERNAL_ERROR', status: 500, correlationId: 'corr-test-123' }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ الأرقام' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('رقم التتبع: corr-test-123');
    });
  });
});
