/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GaragePaymentRequestForm } from './GaragePaymentRequestForm';
import { garageService, type GaragePackageOption } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';

vi.mock('../../services/garageService', () => ({
  garageService: {
    createGaragePaymentRequest: vi.fn(),
  },
}));

const option: GaragePackageOption = { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 };

const renderForm = () =>
  render(<GaragePaymentRequestForm option={option} displayedPrice={450} walletNumber="01009876543" />);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(garageService.createGaragePaymentRequest).mockResolvedValue({ success: true, id: 'req-1' });
});

describe('GaragePaymentRequestForm', () => {
  it('shows the package price, the payment wallet, and the sender-phone input', () => {
    renderForm();

    expect(screen.getByLabelText('طلب تفعيل الباقة')).toHaveTextContent(formatNumberAr(450));
    expect(screen.getByText('01009876543')).toBeInTheDocument();
    expect(screen.getByLabelText('رقم الموبايل اللي حولت منه')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' })).toBeInTheDocument();
  });

  it('rejects an invalid sender phone without calling the server', async () => {
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('اكتب رقم الموبايل اللي حولت منه');
    expect(garageService.createGaragePaymentRequest).not.toHaveBeenCalled();
  });

  it('normalizes Arabic digits in the sender phone before validating', async () => {
    renderForm();

    // ٠١٢٣٤٥٦٧٨٩ digits — the server normalizes them too, and the request succeeds.
    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), {
      target: { value: '٠١٠١٢٣٤٥٦٧٨' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    await waitFor(() => expect(garageService.createGaragePaymentRequest).toHaveBeenCalledTimes(1));
    expect(garageService.createGaragePaymentRequest).toHaveBeenCalledWith('pkg_30', '01012345678', expect.any(String));
  });

  it('submits the request with the selected package and shows the confirmation', async () => {
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    await waitFor(() => expect(garageService.createGaragePaymentRequest).toHaveBeenCalledWith('pkg_30', '01012345678', expect.any(String)));
    expect(await screen.findByLabelText('تم إرسال طلب التفعيل')).toBeInTheDocument();
    expect(screen.getByText('تم إرسال طلب التفعيل للإدارة')).toBeInTheDocument();
    // The form is replaced by the confirmation — no double submit path.
    expect(screen.queryByRole('button', { name: 'إرسال الطلب للإدارة' })).not.toBeInTheDocument();
  });

  it('explains an already-pending request without replacing the form', async () => {
    vi.mocked(garageService.createGaragePaymentRequest).mockRejectedValue(
      new Error('REQUEST_ALREADY_PENDING'),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('في طلب تفعيل لسه تحت المراجعة');
    expect(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' })).toBeInTheDocument();
  });

  it('shows a generic Arabic error for server failures and stays on the form', async () => {
    vi.mocked(garageService.createGaragePaymentRequest).mockRejectedValue(
      new Error('INTERNAL_ERROR'),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('مش قادرين نرسل الطلب دلوقتي');
    expect(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' })).toBeInTheDocument();
  });

  it('disables the submit button while the request is in flight', async () => {
    let resolveSubmit!: (value: { success: boolean; id: string }) => void;
    vi.mocked(garageService.createGaragePaymentRequest).mockImplementation(
      () => new Promise((resolve) => { resolveSubmit = resolve; }),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    expect(screen.getByRole('button', { name: 'جاري الإرسال...' })).toBeDisabled();
    resolveSubmit({ success: true, id: 'req-1' });
    expect(await screen.findByLabelText('تم إرسال طلب التفعيل')).toBeInTheDocument();
  });

  it('reuses the SAME idempotency key across retries after a failed attempt', async () => {
    vi.mocked(garageService.createGaragePaymentRequest)
      .mockRejectedValueOnce(new Error('NETWORK_LOST'))
      .mockResolvedValueOnce({ success: true, id: 'req-2' });
    renderForm();

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));
    await waitFor(() => expect(garageService.createGaragePaymentRequest).toHaveBeenCalledTimes(1));

    const firstKey = vi.mocked(garageService.createGaragePaymentRequest).mock.calls[0][2];
    expect(firstKey).toContain('pkg_30');

    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));
    await waitFor(() => expect(garageService.createGaragePaymentRequest).toHaveBeenCalledTimes(2));

    const calls = vi.mocked(garageService.createGaragePaymentRequest).mock.calls;
    expect(calls[1][2]).toBe(firstKey);
    expect(await screen.findByLabelText('تم إرسال طلب التفعيل')).toBeInTheDocument();
  });

  it('stays functional under StrictMode effect replay', async () => {
    render(
      <StrictMode>
        <GaragePaymentRequestForm option={option} displayedPrice={450} walletNumber="01009876543" />
      </StrictMode>,
    );

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));

    await waitFor(() => expect(garageService.createGaragePaymentRequest).toHaveBeenCalledTimes(1));
    expect(await screen.findByLabelText('تم إرسال طلب التفعيل')).toBeInTheDocument();
  });
});
