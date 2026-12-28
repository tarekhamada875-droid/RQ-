/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GaragePackagesView } from './GaragePackagesView';
import { garageService } from '../../services/garageService';
import { soundManager } from '../../utils/sounds';
import { sweepAllRenewalCoins } from './renewalCoinFlight';
import { formatNumberAr } from '../../utils/money';
import type { Garage } from '../../types';

const mockConfig = vi.hoisted(() => ({
  current: null as null | { paymentWalletNumber?: string; supportPhone?: string },
}));

vi.mock('../../hooks/useBodyScrollLock', () => ({ useBodyScrollLock: () => {} }));

vi.mock('../../hooks/useSystemConfig', () => ({
  useSystemConfig: () => mockConfig.current,
}));

vi.mock('../../utils/sounds', () => ({
  soundManager: { play: vi.fn(), resume: vi.fn() },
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
  // The coin pool is module-level; park everything between tests.
  sweepAllRenewalCoins();
});

describe('GaragePackagesView (view-only)', () => {
  it('opens directly on the prices tab with the «باقتي» tab removed entirely', async () => {
    renderView();

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs.map((tab) => tab.textContent)).toEqual(['الأسعار', 'السجل']);
    expect(screen.getByRole('tab', { name: 'الأسعار' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'باقتي' })).not.toBeInTheDocument();
    expect(screen.queryByText('يوم باقي')).not.toBeInTheDocument();
    expect(screen.queryByText(/وقت التجديد/)).not.toBeInTheDocument();

    expect(await screen.findByText('باقة يومية')).toBeInTheDocument();
    expect(screen.getByText('✓ باقتك')).toBeInTheDocument();
  });

  it('shows the price catalog and marks the current package', async () => {
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    expect(await screen.findByText('باقة يومية')).toBeInTheDocument();
    expect(screen.getByText('باقة أسبوعية')).toBeInTheDocument();
    expect(screen.getByText('✓ باقتك')).toBeInTheDocument();
    expect(screen.getByText(formatNumberAr(450))).toBeInTheDocument();
  });

  it('shows the currency small and beside the price on each card', async () => {
    renderView();
    expect(await screen.findByText('باقة يومية')).toBeInTheDocument();

    const price = screen.getByText(formatNumberAr(20));
    const priceLine = price.parentElement;
    expect(priceLine).toHaveClass('inline-flex', 'items-baseline');
    expect(priceLine?.textContent).toBe(`${formatNumberAr(20)} ج.م`);
    const currency = priceLine?.lastElementChild;
    expect(currency).toHaveTextContent('ج.م');
    expect(currency).toHaveClass('text-[11px]');
  });

  it('gives every card the same structure so row heights never differ', async () => {
    vi.mocked(garageService.getPackages).mockResolvedValue([
      { id: 'p1', name: 'اشتراك ١ يوم', days: 1, priceEgp: 20 },
      { id: 'p2', name: 'باقة مخصصة', days: 7, priceEgp: 100 },
    ]);
    const { container } = renderView();
    expect(await screen.findByText('اشتراك ١ يوم')).toBeInTheDocument();

    const cards = container.querySelectorAll('button[aria-pressed]');
    expect(cards).toHaveLength(2);
    // Both cards reserve the days line — as visible text or an invisible
    // placeholder — so no card can become taller than another and no row
    // can be bigger than another.
    const daysInName = cards[0].lastElementChild;
    expect(daysInName).toHaveClass('leading-relaxed');
    expect(daysInName).toHaveAttribute('aria-hidden', 'true');
    expect(daysInName?.textContent).toBe('\u00a0');
    const custom = cards[1].lastElementChild;
    expect(custom).toHaveClass('leading-relaxed');
    expect(custom).not.toHaveAttribute('aria-hidden');
    expect(custom?.textContent).toBe('٧ يوم');
    // Names stay on one line, so a long custom name cannot grow a card either.
    expect(cards[0].querySelector('.truncate')).not.toBeNull();
    expect(cards[1].querySelector('.truncate')).not.toBeNull();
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

    const receipt = await screen.findByLabelText('تجديد الباقة');
    // The auto-select lands on the garage's own package (p3) one render after
    // the catalog arrives — wait for the stable price, not the transient one.
    await waitFor(() =>
      expect(receipt.querySelector('[data-renewal-price-slot]')?.textContent).toBe(formatNumberAr(450)),
    );
    const monthly = screen.getByRole('button', { name: /باقة شهرية/ });
    const daily = screen.getByRole('button', { name: /باقة يومية/ });
    expect(monthly).toHaveAttribute('aria-pressed', 'true');
    expect(daily).toHaveClass('tactile-press');

    fireEvent.click(daily);

    expect(daily).toHaveAttribute('aria-pressed', 'true');
    expect(monthly).toHaveAttribute('aria-pressed', 'false');
    // The new price renders in the same receipt with its arrival animation,
    // number in the coin slot and the currency beside it.
    const freshReceipt = screen.getByLabelText('تجديد الباقة');
    expect(freshReceipt.querySelector('strong')).toHaveClass('arrive-in');
    expect(freshReceipt.textContent).toContain(`${formatNumberAr(20)} ج.م`);
    expect(freshReceipt.querySelector('[data-renewal-price-slot]')?.textContent).toBe(formatNumberAr(20));
  });

  it('keeps the cards and the renewal receipt height stable across selections', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    const daily = await screen.findByRole('button', { name: /باقة يومية/ });
    const monthly = screen.getByRole('button', { name: /باقة شهرية/ });
    // Rows are content-sized and the grid is scaled down to fit the available
    // height without scrolling, so cards never resize or get clipped.
    const grid = daily.parentElement;
    expect(grid).toHaveClass('auto-rows-max', 'origin-top');
    expect(grid?.parentElement).toHaveClass('overflow-hidden');
    expect(grid?.parentElement?.parentElement).toHaveClass('overflow-hidden');

    // Step 1 is always the same two lines — «حوّل <price> ج.م» then «للمحفظة» —
    // so its height cannot change with the price or the coin beats.
    const assertStep1 = (price: number) => {
      const receipt = screen.getByLabelText('تجديد الباقة');
      const slot = receipt.querySelector('[data-renewal-price-slot]');
      expect(slot?.textContent).toBe(formatNumberAr(price));
      const priceLine = slot?.parentElement?.parentElement;
      expect(priceLine).toHaveClass('block', 'whitespace-nowrap');
      expect(priceLine?.textContent).toBe(`حوّل ${formatNumberAr(price)} ج.م`);
      const step1 = priceLine?.parentElement;
      expect(step1?.textContent).toBe(`حوّل ${formatNumberAr(price)} ج.م للمحفظة`);
      expect(step1?.lastElementChild).toHaveClass('block');
      expect(step1?.lastElementChild?.textContent).toBe('للمحفظة');
    };

    fireEvent.click(daily);
    assertStep1(20);
    fireEvent.click(monthly);
    assertStep1(450);
  });

  it('plays the kalimba cue on every package tap — including re-taps', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));

    await screen.findByLabelText('تجديد الباقة');
    expect(soundManager.play).not.toHaveBeenCalled();

    const daily = screen.getByRole('button', { name: /باقة يومية/ });
    fireEvent.click(daily);
    expect(soundManager.play).toHaveBeenCalledTimes(1);
    expect(soundManager.play).toHaveBeenCalledWith('kalimba');

    // The prototype replays identically on every tap.
    fireEvent.click(daily);
    expect(soundManager.play).toHaveBeenCalledTimes(2);
  });

  it('flies 5 coins into the renewal slot, climbs the amount, and lands the full price', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));
    await screen.findByLabelText('تجديد الباقة');

    const animateStub = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }));
    (HTMLElement.prototype as unknown as { animate?: unknown }).animate = animateStub;
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: /باقة يومية/ }));

      // Beat 0: the flight launched, the slot is zeroed, 5 pooled coins exist.
      const slot = document.querySelector<HTMLElement>('[data-renewal-price-slot]');
      expect(slot).not.toBeNull();
      expect(slot!.textContent).toBe(formatNumberAr(0));
      expect(animateStub).toHaveBeenCalledTimes(5);
      expect(document.querySelectorAll('[data-rq-flight="renewal-coin"]')).toHaveLength(5);

      // Each landing climbs a fifth of the price (20 EGP → ٤ → ٨ → ١٢ → ١٦ → ٢٠).
      vi.advanceTimersByTime(400);
      expect(slot!.textContent).toBe(formatNumberAr(4));
      vi.advanceTimersByTime(65);
      expect(slot!.textContent).toBe(formatNumberAr(8));
      vi.advanceTimersByTime(65);
      expect(slot!.textContent).toBe(formatNumberAr(12));
      vi.advanceTimersByTime(65);
      expect(slot!.textContent).toBe(formatNumberAr(16));
      vi.advanceTimersByTime(65);
      expect(slot!.textContent).toBe(formatNumberAr(20));

      // The final landing snaps the mint fill and plays the squash-pop.
      expect(slot).toHaveClass('renewal-price-landed', 'renewal-price-pop');
      vi.advanceTimersByTime(380);
      expect(slot).not.toHaveClass('renewal-price-landed');
      expect(slot).not.toHaveClass('renewal-price-pop');
    } finally {
      vi.useRealTimers();
      delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
    }
  });

  it('keeps the full price rendered with no coin beats when Web Animations are unavailable', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'الأسعار' }));
    await screen.findByLabelText('تجديد الباقة');

    // Force the no-WAAPI path regardless of the jsdom build.
    const proto = HTMLElement.prototype as unknown as { animate?: unknown };
    const original = proto.animate;
    delete proto.animate;
    try {
      fireEvent.click(screen.getByRole('button', { name: /باقة يومية/ }));

      const receipt = screen.getByLabelText('تجديد الباقة');
      expect(receipt.textContent).toContain(`${formatNumberAr(20)} ج.م`);
      const slot = receipt.querySelector<HTMLElement>('[data-renewal-price-slot]');
      expect(slot?.textContent).toBe(formatNumberAr(20));
      expect(slot).not.toHaveClass('renewal-price-landed');
    } finally {
      if (typeof original === 'function') proto.animate = original;
    }
  });
});
