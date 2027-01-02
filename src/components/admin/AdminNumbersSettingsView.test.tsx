/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AdminNumbersSettingsView } from './AdminNumbersSettingsView';
import { adminSystemConfigService } from '../../services/adminSystemConfigService';
import { ApiError } from '../../api/apiClient';

const mockConfig = vi.hoisted(() => ({
  current: null as null | { paymentWalletNumber?: string },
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
  mockConfig.current = { paymentWalletNumber: '01009876543' };
  vi.mocked(adminSystemConfigService.updateSystemConfig).mockResolvedValue(undefined);
});

describe('AdminNumbersSettingsView (wallet-only, owner decision 2027-01)', () => {
  it('prefills the wallet number and returns to settings', () => {
    const onCancel = vi.fn();
    render(<AdminNumbersSettingsView onCancel={onCancel} />);

    expect(screen.getByLabelText('رقم المحفظة')).toHaveValue('01009876543');
    // The old support-phone field is gone from the client entirely.
    expect(screen.queryByLabelText('رقم هاتف الأدمن')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'الرجوع' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('saves only the wallet number and shows success after the server confirms', async () => {
    let resolveSave!: () => void;
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockImplementation(
      () => new Promise<void>((resolve) => { resolveSave = resolve; }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('رقم المحفظة'), { target: { value: ' 01011112222 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ رقم المحفظة' }));

    expect(adminSystemConfigService.updateSystemConfig).toHaveBeenCalledWith({
      paymentWalletNumber: '01011112222',
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    await act(async () => { resolveSave(); });
    expect(await screen.findByRole('status')).toHaveTextContent('تم حفظ رقم المحفظة بنجاح.');
    expect(showToast).toHaveBeenCalledWith('تم حفظ رقم المحفظة بنجاح.', 'success');
  });

  it('shows a specific wallet validation error without showing success', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('Invalid wallet', { code: 'INVALID_PAYMENT_WALLET_NUMBER', status: 400 }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ رقم المحفظة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('رقم المحفظة غير صالح.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('رقم المحفظة غير صالح.', 'error');
  });

  it('shows a network error with retry instructions', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('offline', { code: 'NETWORK_ERROR', status: 0 }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ رقم المحفظة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('تعذر الاتصال بالخادم. تحقق من اتصالك بالإنترنت.');
  });

  it('includes the tracking reference for server failures', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(
      new ApiError('server error', { code: 'INTERNAL_ERROR', status: 500, correlationId: 'corr-test-123' }),
    );
    render(<AdminNumbersSettingsView onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ رقم المحفظة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('رقم التتبع: corr-test-123');
  });
});
