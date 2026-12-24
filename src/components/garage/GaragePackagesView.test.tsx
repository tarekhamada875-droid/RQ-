/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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

afterEach(() => {
  delete (HTMLElement.prototype as any).animate;
  document.querySelectorAll('[data-rq-package-price-flight]').forEach((element) => element.remove());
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

  it('keeps both renewal arrows continuously animated', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    const receipt = await screen.findByLabelText('تجديد الباقة');
    expect(receipt.querySelectorAll('.renewal-arrow')).toHaveLength(2);
    expect(receipt.querySelector('.renewal-arrow-track')).toHaveAttribute('aria-hidden', 'true');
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

  it('flies the clicked package price into step one at 10x size for 3 seconds', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    const sourceRect = { left: 20, top: 100, width: 80, height: 30, right: 100, bottom: 130, x: 20, y: 100, toJSON: () => ({}) } as DOMRect;
    const targetRect = { left: 220, top: 500, width: 100, height: 20, right: 320, bottom: 520, x: 220, y: 500, toJSON: () => ({}) } as DOMRect;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'SPAN' && this.textContent === formatNumberAr(20)) return sourceRect;
      if (this.tagName === 'STRONG') return targetRect;
      return originalGetBoundingClientRect.call(this);
    });
    const animateMock = vi.fn(function (_keyframes: unknown, _options: unknown) {
      return { finished: { catch: () => {} }, cancel: vi.fn(), onfinish: null, oncancel: null };
    });
    (HTMLElement.prototype as any).animate = animateMock;

    try {
      renderView();
      fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));
      const daily = await screen.findByRole('button', { name: /باقة يومية/ });
      expect(await screen.findByLabelText('تجديد الباقة')).toBeInTheDocument();

      fireEvent.click(daily);

      const flight = document.querySelector<HTMLElement>('[data-rq-package-price-flight="true"]');
      expect(flight).toBeInTheDocument();
      expect(flight).toHaveTextContent(formatNumberAr(20));
      expect(flight).toHaveAttribute('aria-hidden', 'true');
      expect(flight).toHaveStyle({ zIndex: '120' });
      expect(screen.getByText('٢٠ ج.م')).toHaveStyle({ opacity: '0' });
      expect(animateMock).toHaveBeenCalled();
      const [keyframes, options] = animateMock.mock.calls[0] as [
        Array<{ transform: string }>,
        { duration: number },
      ];
      expect(options.duration).toBe(3000);
      expect(keyframes.some((frame) => frame.transform.includes('scale(10)'))).toBe(true);
      expect(keyframes[keyframes.length - 1].transform).toContain('scale(1)');

      fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));
      expect(document.querySelector('[data-rq-package-price-flight="true"]')).not.toBeInTheDocument();
      expect(screen.getByText('٢٠ ج.م')).toHaveStyle({ opacity: '1' });
    } finally {
      rectSpy.mockRestore();
    }
  });
});
