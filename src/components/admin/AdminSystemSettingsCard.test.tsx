/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminSystemSettingsCard } from './AdminSystemSettingsCard';
import { adminSystemConfigService } from '../../services/adminSystemConfigService';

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

describe('AdminSystemSettingsCard', () => {
  it('prefills the wallet and admin phone from system config', () => {
    render(<AdminSystemSettingsCard />);

    expect(screen.getByLabelText('رقم المحفظة')).toHaveValue('01009876543');
    expect(screen.getByLabelText('رقم هاتف الأدمن')).toHaveValue('01055556666');
  });

  it('saves both numbers through the system config service', async () => {
    render(<AdminSystemSettingsCard />);

    fireEvent.change(screen.getByLabelText('رقم المحفظة'), { target: { value: ' 01011112222 ' } });
    fireEvent.change(screen.getByLabelText('رقم هاتف الأدمن'), { target: { value: ' 01033334444 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ الإعدادات' }));

    await waitFor(() => {
      expect(adminSystemConfigService.updateSystemConfig).toHaveBeenCalledWith({
        paymentWalletNumber: '01011112222',
        supportPhone: '01033334444',
      });
    });
    expect(showToast).toHaveBeenCalledWith('تم حفظ إعدادات النظام', 'success');
  });

  it('shows an error toast when saving fails', async () => {
    vi.mocked(adminSystemConfigService.updateSystemConfig).mockRejectedValue(new Error('fail'));
    render(<AdminSystemSettingsCard />);

    fireEvent.click(screen.getByRole('button', { name: 'حفظ الإعدادات' }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('تعذر حفظ الإعدادات — حاول مرة أخرى', 'error');
    });
  });
});
