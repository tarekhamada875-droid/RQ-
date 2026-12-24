/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GaragePackagesView } from './GaragePackagesView';
import { garageService } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import type { Garage } from '../../types';

const mockConfig = vi.hoisted(() => ({
  current: null as null | { paymentWalletNumber?: string; supportPhone?: string },
}));

vi.mock('../../hooks/useBodyScrollLock', () => ({ useBodyScrollLock: () => {} }));

vi.mock('../../hooks/useSystemConfig', () => ({
  useSystemConfig: () => mockConfig.current,
}));

vi.mock('../../services/garageService', () => ({
  garageService: {
    getPackages: vi.fn(),
    getMyPackageSales: vi.fn(),
    getReferrer: vi.fn(),
  },
}));

const DAY_MS = 86_400_000;

const garage = {
  id: 'g-1',
  name: 'جراج الاختبار',
  packageId: 'p3',
  packageName: 'باقة شهرية',
  packageEndsAt: Date.now() + 25 * DAY_MS,
} as unknown as Garage;

const options = [
  { id: 'p1', name: 'باقة يومية', days: 1, priceEgp: 20 },
  { id: 'p2', name: 'باقة أسبوعية', days: 7, priceEgp: 100 },
  { id: 'p3', name: 'باقة شهرية', days: 30, priceEgp: 450 },
];

const sales = [
  { id: 's1', garageId: 'g-1', packageName: 'باقة شهرية', days: 30, priceEgp: 450, createdAt: Date.now() - 5 * DAY_MS },
  { id: 's2', garageId: 'g-1', packageName: 'باقة أسبوعية', days: 7, priceEgp: 100, createdAt: Date.now() - 35 * DAY_MS },
];

const renderView = () =>
  render(<GaragePackagesView garage={garage} onClose={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.current = null;
  vi.mocked(garageService.getPackages).mockResolvedValue(options);
  vi.mocked(garageService.getMyPackageSales).mockResolvedValue({
    sales,
    hasMore: false,
    nextCursor: null,
  });
  vi.mocked(garageService.getReferrer).mockResolvedValue(null);
});

describe('GaragePackagesView (view-only)', () => {
  it('shows the current package with Arabic days and no charge actions', async () => {
    renderView();

    expect(await screen.findByText('باقة شهرية')).toBeInTheDocument();
    expect(screen.getByText(formatNumberAr(25))).toBeInTheDocument();
    expect(screen.getByText('يوم باقي')).toBeInTheDocument();
    expect(screen.getByText(/وقت التجديد/)).toBeInTheDocument();
    expect(screen.getByText(/الصفحة للعرض فقط/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /شحن|تأكيد|تجديد/ })).not.toBeInTheDocument();
  });

  it('shows the price catalog and marks the current package', async () => {
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    expect(await screen.findByText('باقة يومية')).toBeInTheDocument();
    expect(screen.getByText('باقة أسبوعية')).toBeInTheDocument();
    expect(screen.getByText('✓ باقتك')).toBeInTheDocument();
    expect(screen.getByText(formatNumberAr(450))).toBeInTheDocument();
  });

  it('shows a duplicated package duration only once and keeps it for custom names', async () => {
    vi.mocked(garageService.getPackages).mockResolvedValue([
      { id: 'p1', name: 'اشتراك ١ يوم', days: 1, priceEgp: 20 },
      { id: 'p2', name: 'باقة مخصصة', days: 7, priceEgp: 100 },
    ]);
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    const namedWithDuration = await screen.findByRole('button', { name: /اشتراك ١ يوم/ });
    const customName = screen.getByRole('button', { name: /باقة مخصصة/ });
    expect(namedWithDuration.textContent?.match(/١ يوم/g) ?? []).toHaveLength(1);
    expect(customName.textContent).toContain('٧ يوم');
  });

  it('shows the purchase history receipt', async () => {
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'السجل' }));

    expect(await screen.findByText('مرات الشحن السابقة')).toBeInTheDocument();
    expect(screen.getByText(/باقة شهرية ·/)).toBeInTheDocument();
    expect(screen.getByText(/باقة أسبوعية ·/)).toBeInTheDocument();
    expect(screen.getByText(`${formatNumberAr(450)} ج.م`)).toBeInTheDocument();
    expect(screen.getByText(`${formatNumberAr(100)} ج.م`)).toBeInTheDocument();
  });

  it('keeps the current-package tab working when the catalog fails (offline)', async () => {
    vi.mocked(garageService.getPackages).mockRejectedValue(new Error('offline'));
    vi.mocked(garageService.getMyPackageSales).mockRejectedValue(new Error('offline'));
    renderView();

    expect(await screen.findByText('باقة شهرية')).toBeInTheDocument();
    expect(screen.getByText(formatNumberAr(25))).toBeInTheDocument();
  });

  it('shows the wallet number and the delegate phone in the renewal steps', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    vi.mocked(garageService.getReferrer).mockResolvedValue({ name: 'المندوب أحمد', phone: '01011112222' });
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    expect(await screen.findByText('رقم المحفظة للتحويل')).toBeInTheDocument();
    expect(screen.getAllByText('٠١٠')).toHaveLength(2);
    expect(screen.getByText('٠٩٨')).toBeInTheDocument();
    expect(screen.getByText('رقم المندوب')).toBeInTheDocument();
    expect(screen.getByText('اتصل بمندوبك للتفعيل')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:01011112222');
  });

  it('falls back to the admin phone when the garage has no delegate', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    expect(await screen.findByText('رقم المحفظة للتحويل')).toBeInTheDocument();
    expect(screen.getByText('رقم الإدارة')).toBeInTheDocument();
    expect(screen.getByText('اتصل بالإدارة للتفعيل')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:01055556666');
  });

  it('keeps the demo renewal arrows continuously animated', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    const receipt = await screen.findByLabelText('تجديد الباقة');
    expect(receipt.querySelectorAll('.renewal-arrow')).toHaveLength(2);
    expect(receipt.querySelector('.renewal-arrow-1')).toBeInTheDocument();
    expect(receipt.querySelector('.renewal-arrow-2')).toBeInTheDocument();
    expect(receipt.querySelector('.renewal-arrow-track')).toHaveAttribute('data-renewal-arrow-track', 'true');
    expect(receipt.querySelector('.renewal-arrow-track')).toHaveAttribute('aria-hidden', 'true');
    const track = receipt.querySelector<HTMLElement>('.renewal-arrow-track')!;
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 200 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(track?.style.getPropertyValue('--track-shift')).toBe('-188px');
  });

  it('flies the selected price into step one and lands it', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    const sourceRect = { left: 20, top: 100, width: 80, height: 30, right: 100, bottom: 130, x: 20, y: 100, toJSON: () => ({}) } as DOMRect;
    const targetRect = { left: 220, top: 500, width: 100, height: 20, right: 320, bottom: 520, x: 220, y: 500, toJSON: () => ({}) } as DOMRect;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-package-price') === 'p1') return sourceRect;
      if (this.hasAttribute('data-renewal-step-one-price')) return targetRect;
      return originalGetBoundingClientRect.call(this);
    });
    let finishFlight: (() => void) | null = null;
    const animateMock = vi.fn(function () {
      const animation = {
        onfinish: null as null | (() => void),
        oncancel: null as null | (() => void),
        cancel: vi.fn(),
      };
      finishFlight = () => animation.onfinish?.();
      return animation;
    });
    (HTMLElement.prototype as any).animate = animateMock;

    try {
      renderView();
      fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));
      const daily = await screen.findByRole('button', { name: /باقة يومية/ });
      fireEvent.click(daily);

      await waitFor(() => expect(document.querySelector('[data-rq-package-price-flight="true"]')).toBeInTheDocument());
      await waitFor(() => expect(animateMock).toHaveBeenCalled());
      const flyer = document.querySelector<HTMLElement>('[data-rq-package-price-flight="true"]');
      expect(flyer).toBeInTheDocument();
      expect(flyer).toHaveTextContent('٢٠');
      expect(animateMock).toHaveBeenCalled();
      expect(screen.getByText('٢٠ ج.م')).toHaveStyle({ opacity: '0' });

      await act(async () => {
        const finish = finishFlight as unknown as () => void;
        finish();
      });
      await waitFor(() => expect(screen.getByText('٢٠ ج.م')).toHaveStyle({ opacity: '1' }));
      expect(screen.getByText('٢٠ ج.م')).toHaveClass('landed');
    } finally {
      rectSpy.mockRestore();
      delete (HTMLElement.prototype as any).animate;
      document.querySelectorAll('[data-rq-package-price-flight="true"]').forEach((element) => element.remove());
    }
  });

  it('animates the renewal price when a different plan is selected', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    expect(await screen.findByText('٤٥٠ ج.م')).toBeInTheDocument();
    const monthly = screen.getByRole('button', { name: /باقة شهرية/ });
    const daily = screen.getByRole('button', { name: /باقة يومية/ });
    expect(monthly).toHaveAttribute('aria-pressed', 'true');
    expect(daily).toHaveClass('tactile-press');

    fireEvent.click(daily);

    expect(daily).toHaveAttribute('aria-pressed', 'true');
    expect(monthly).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('٢٠ ج.م')).toHaveClass('arrive-in');
    expect(screen.queryByText('٤٥٠ ج.م')).not.toBeInTheDocument();
    expect(screen.getByLabelText('تجديد الباقة')).toHaveClass('arrive-in');
  });
});
