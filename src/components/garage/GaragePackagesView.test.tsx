/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
vi.mock('../../hooks/useSystemConfig', () => ({ useSystemConfig: () => mockConfig.current }));
vi.mock('../../utils/sounds', () => ({ soundManager: { play: vi.fn(), resume: vi.fn() } }));
vi.mock('../../services/garageService', () => ({
  garageService: {
    getPackages: vi.fn(),
    getMyPackageSales: vi.fn(),
    getReferrer: vi.fn(),
  },
}));

const DAY_MS = 86_400_000;
const animationProto = HTMLElement.prototype as unknown as { animate?: unknown };
let originalAnimate: unknown;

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

const renderView = () => render(<GaragePackagesView garage={garage} onClose={vi.fn()} />);
const card = (id: string) => document.querySelector<HTMLElement>(`[data-package-id="${id}"]`)!;
const priceSlot = () => document.querySelector<HTMLElement>('[data-renewal-price-slot]')!;

beforeEach(() => {
  originalAnimate = animationProto.animate;
  delete animationProto.animate;
  vi.clearAllMocks();
  mockConfig.current = null;
  vi.mocked(garageService.getPackages).mockResolvedValue(options);
  vi.mocked(garageService.getMyPackageSales).mockResolvedValue({ sales, hasMore: false, nextCursor: null });
  vi.mocked(garageService.getReferrer).mockResolvedValue(null);
});

afterEach(() => {
  sweepAllRenewalCoins();
  vi.useRealTimers();
  if (typeof originalAnimate === 'function') animationProto.animate = originalAnimate;
  else delete animationProto.animate;
});

describe('GaragePackagesView', () => {
  it('opens on prices, keeps history as a tab, and does not repeat remaining days', async () => {
    renderView();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['الأسعار', 'السجل']);
    expect(screen.getByRole('tab', { name: 'الأسعار' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'باقتي' })).not.toBeInTheDocument();
    expect(screen.queryByText('يوم باقي')).not.toBeInTheDocument();
    expect(screen.queryByText(/وقت التجديد/)).not.toBeInTheDocument();

    expect(await screen.findByText('١ يوم')).toBeInTheDocument();
    expect(screen.getByText('✓ باقتك')).toBeInTheDocument();
  });

  it.each([1, 2, 3, 4, 5])('renders %i packages in the dynamic grid', async (count) => {
    vi.mocked(garageService.getPackages).mockResolvedValue(
      Array.from({ length: count }, (_, index) => ({
        id: `p${index + 1}`,
        name: `باقة ${index + 1}`,
        days: (index + 1) * 10,
        priceEgp: (index + 1) * 100,
      })),
    );
    const { container } = renderView();

    await waitFor(() => expect(container.querySelectorAll('[data-package-card]')).toHaveLength(count));
    expect(container.querySelector('[data-packages-grid]')).toHaveClass('packages');
    expect(container.querySelector('main')).toHaveClass('overflow-y-auto', 'overflow-x-hidden');
  });

  it('shows only Arabic duration labels and prices for named and custom packages', async () => {
    vi.mocked(garageService.getPackages).mockResolvedValue([
      { id: 'p1', name: 'اشتراك 10 أيام', days: 10, priceEgp: 200 },
      { id: 'p2', name: 'باقة مخصصة', days: 7, priceEgp: 100 },
    ]);
    renderView();

    await waitFor(() => expect(card('p1')).toHaveTextContent('١٠ أيام'));
    const namedCard = card('p1');
    const customCard = card('p2');
    expect(namedCard).not.toHaveTextContent('اشتراك');
    expect(namedCard).not.toHaveTextContent('10');
    expect(namedCard).toHaveTextContent(formatNumberAr(200));
    expect(customCard).toHaveTextContent('٧ أيام');
    expect(customCard).toHaveTextContent(formatNumberAr(100));
    expect(customCard).not.toHaveTextContent('باقة مخصصة');
  });

  it('keeps the previous-payment history tab', async () => {
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'السجل' }));

    expect(await screen.findByText('مرات الشحن السابقة')).toBeInTheDocument();
    expect(screen.getByText(/باقة شهرية ·/)).toBeInTheDocument();
    expect(screen.getByText(/باقة أسبوعية ·/)).toBeInTheDocument();
    expect(screen.getByText(`${formatNumberAr(450)} ج.م`)).toBeInTheDocument();
  });

  it('shows the wallet, delegate call, and WhatsApp actions', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    vi.mocked(garageService.getReferrer).mockResolvedValue({ name: 'المندوب أحمد', phone: '01011112222' });
    renderView();

    const receipt = await screen.findByLabelText('تجديد الباقة');
    expect(receipt).toHaveTextContent('المحفظة');
    expect(receipt).toHaveTextContent('مندوبك');
    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:01011112222');
    expect(screen.getByRole('link', { name: 'واتساب' })).toHaveAttribute('href', 'https://wa.me/201011112222');
    expect(receipt.querySelectorAll('.renewal-arrow')).toHaveLength(2);
  });

  it('falls back to the admin contact', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();

    const receipt = await screen.findByLabelText('تجديد الباقة');
    expect(receipt).toHaveTextContent('الإدارة');
    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:01055556666');
    expect(screen.getByRole('link', { name: 'واتساب' })).toHaveAttribute('href', 'https://wa.me/201055556666');
  });

  it('keeps ادفع beside the selected price and updates on selection', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    await screen.findByLabelText('تجديد الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));
    const receipt = screen.getByLabelText('تجديد الباقة');
    expect(receipt).toHaveTextContent('باقتك');

    const payLabel = screen.getByText('ادفع');
    expect(payLabel.parentElement).toContainElement(priceSlot());
    expect(payLabel.parentElement).toHaveClass('flex', 'items-center', 'justify-between');

    fireEvent.click(card('p1'));
    expect(card('p1')).toHaveAttribute('aria-pressed', 'true');
    expect(card('p3')).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(priceSlot()).toHaveTextContent(formatNumberAr(20)));
    expect(receipt).toHaveTextContent('الباقة');
    expect(receipt).not.toHaveTextContent('باقتك');
    expect(document.querySelectorAll('[data-rq-flight="renewal-coin"]')).toHaveLength(0);
  });

  it('replays the price animation from the replay button', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    await screen.findByLabelText('تجديد الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));

    fireEvent.click(screen.getByRole('button', { name: 'حركة السعر' }));
    expect(soundManager.play).toHaveBeenCalledWith('kalimba');
    expect(priceSlot()).toHaveTextContent(formatNumberAr(450));
  });

  it('flies five coins while other package prices stay visible', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543', supportPhone: '01055556666' };
    renderView();
    await screen.findByLabelText('تجديد الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));

    const animateStub = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }));
    animationProto.animate = animateStub;
    vi.useFakeTimers();
    fireEvent.click(card('p1'));

    expect(priceSlot()).toHaveTextContent(formatNumberAr(0));
    expect(animateStub).toHaveBeenCalledTimes(5);
    expect(document.querySelectorAll('[data-rq-flight="renewal-coin"]')).toHaveLength(5);
    expect(card('p2')).toHaveClass('compare');
    expect(card('p2')).toHaveTextContent(formatNumberAr(100));
    expect(card('p3')).toHaveTextContent(formatNumberAr(450));

    await act(async () => {
      vi.advanceTimersByTime(1_100);
      await Promise.resolve();
    });
    expect(priceSlot()).toHaveTextContent(formatNumberAr(20));
    expect(document.querySelectorAll('.package.compare')).toHaveLength(0);
  });
});
