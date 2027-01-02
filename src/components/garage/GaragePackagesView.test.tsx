/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GaragePackagesView } from './GaragePackagesView';
import { garageService } from '../../services/garageService';
import { soundManager } from '../../utils/sounds';
import { launchRenewalPriceTagFlight, sweepRenewalPriceTagFlight } from './renewalPriceFlight';
import { formatNumberAr } from '../../utils/money';
import type { Garage } from '../../types';

const mockConfig = vi.hoisted(() => ({
  current: null as null | { paymentWalletNumber?: string },
}));
const mockOnline = vi.hoisted(() => ({ current: true }));

vi.mock('../../hooks/useBodyScrollLock', () => ({ useBodyScrollLock: () => {} }));
vi.mock('../../hooks/useOnlineStatus', () => ({ useOnlineStatus: () => ({ isOnline: mockOnline.current }) }));
vi.mock('../../hooks/useSystemConfig', () => ({ useSystemConfig: () => mockConfig.current }));
vi.mock('../../utils/sounds', () => ({ soundManager: { play: vi.fn(), resume: vi.fn() } }));
vi.mock('./renewalPriceFlight', () => ({
  launchRenewalPriceTagFlight: vi.fn(),
  sweepRenewalPriceTagFlight: vi.fn(),
}));
vi.mock('../../services/garageService', () => ({
  garageService: {
    getPackages: vi.fn(),
    getMyPackageSales: vi.fn(),
    createGaragePaymentRequest: vi.fn(),
  },
}));

const DAY_MS = 86_400_000;
type FlightOptions = Parameters<typeof launchRenewalPriceTagFlight>[0];
let latestFlight: FlightOptions | null = null;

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
  latestFlight = null;
  vi.clearAllMocks();
  mockConfig.current = null;
  mockOnline.current = true;
  vi.mocked(garageService.getPackages).mockResolvedValue(options);
  vi.mocked(garageService.getMyPackageSales).mockResolvedValue({ sales, hasMore: false, nextCursor: null });
  vi.mocked(garageService.createGaragePaymentRequest).mockResolvedValue({ success: true, id: 'req-1' });
  vi.mocked(launchRenewalPriceTagFlight).mockImplementation((opts) => {
    latestFlight = opts;
    opts.onLand();
    return { cancel: vi.fn() };
  });
});

afterEach(() => {
  sweepRenewalPriceTagFlight();
});

describe('GaragePackagesView', () => {
  it('opens on the approved prices screen and keeps history as a tab', async () => {
    renderView();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['الأسعار', 'السجل']);
    expect(screen.getByRole('tab', { name: 'الأسعار' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText('يوم باقي')).not.toBeInTheDocument();
    expect(screen.queryByText(/وقت التجديد/)).not.toBeInTheDocument();
    expect(await screen.findByText('باقة ١ يوم')).toBeInTheDocument();
    expect(screen.queryByText('✓ باقتك')).not.toBeInTheDocument();
    expect(launchRenewalPriceTagFlight).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4, 5, 6])('renders %i packages in the horizontal tray', async (count) => {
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
    expect(container.querySelector('[data-packages-grid]')).toHaveClass('package-tray');
    expect(container.querySelector('[data-packages-grid]')).toHaveAttribute('data-count', String(count));
    expect(container.querySelector('.packages-feed')).toBeInTheDocument();
  });

  it('shows only Arabic duration labels and prices for named and custom packages', async () => {
    vi.mocked(garageService.getPackages).mockResolvedValue([
      { id: 'p1', name: 'اشتراك 10 أيام', days: 10, priceEgp: 200 },
      { id: 'p2', name: 'باقة مخصصة', days: 7, priceEgp: 100 },
    ]);
    renderView();

    const namedLabel = await screen.findByText('باقة ١٠ أيام');
    const namedCard = namedLabel.closest('[data-package-card]')!;
    const customCard = card('p2');
    expect(namedCard).not.toHaveTextContent('اشتراك');
    expect(namedCard).not.toHaveTextContent('10');
    expect(namedCard).toHaveTextContent(formatNumberAr(200));
    expect(customCard).toHaveTextContent('باقة ٧ أيام');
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

  it('renders the direct payment-request form with wallet and sender phone — no call actions', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543' };
    renderView();

    const form = await screen.findByLabelText('طلب تفعيل الباقة');
    expect(form).toHaveTextContent('حوّل');
    expect(form).toHaveTextContent('01009876543');
    expect(screen.getByLabelText('رقم الموبايل اللي حولت منه')).toBeInTheDocument();
    // The old step UI and delegate/admin call actions are gone.
    expect(form).not.toHaveTextContent('الخطوة ١');
    expect(form).not.toHaveTextContent('الخطوة ٢');
    expect(screen.queryByRole('link', { name: 'اتصال' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'واتساب' })).not.toBeInTheDocument();
  });

  it('never fetches a referrer or any delegate contact', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543' };
    renderView();
    await screen.findByLabelText('طلب تفعيل الباقة');
    // The referrer/contact API no longer exists on the service at all.
    expect('getReferrer' in garageService).toBe(false);
  });

  it('keeps the selected price beside حوّل and plays kalimba on selection', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543' };
    renderView();
    await screen.findByLabelText('طلب تفعيل الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));

    expect(screen.getByText('حوّل').parentElement).toContainElement(priceSlot());
    fireEvent.click(card('p1'));

    await waitFor(() => expect(priceSlot()).toHaveTextContent(formatNumberAr(20)));
    expect(card('p1')).toHaveAttribute('aria-pressed', 'true');
    expect(card('p3')).toHaveAttribute('aria-pressed', 'false');
    expect(soundManager.play).toHaveBeenCalledWith('kalimba');
    expect(launchRenewalPriceTagFlight).toHaveBeenCalledTimes(1);
    expect(card('p2')).toHaveTextContent(formatNumberAr(100));
    expect(card('p3')).toHaveTextContent(formatNumberAr(450));
  });

  it('flies one price tag and updates the receipt only when it lands', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543' };
    vi.mocked(launchRenewalPriceTagFlight).mockImplementation((opts) => {
      latestFlight = opts;
      return { cancel: vi.fn() };
    });
    renderView();
    await screen.findByLabelText('طلب تفعيل الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));

    fireEvent.click(card('p1'));

    expect(priceSlot()).toHaveTextContent(formatNumberAr(450));
    expect(latestFlight?.label).toBe(formatNumberAr(20));
    expect(card('p2')).toHaveTextContent(formatNumberAr(100));
    expect(card('p3')).toHaveTextContent(formatNumberAr(450));

    act(() => {
      latestFlight?.onLand();
    });
    expect(priceSlot()).toHaveTextContent(formatNumberAr(20));
  });

  it('loads older history pages with the cursor and keeps existing rows', async () => {
    const olderSale = {
      id: 's3',
      garageId: 'g-1',
      packageName: 'باقة قديمة',
      days: 1,
      priceEgp: 20,
      createdAt: Date.now() - 65 * DAY_MS,
    };
    vi.mocked(garageService.getMyPackageSales)
      .mockResolvedValueOnce({ sales, hasMore: true, nextCursor: '2000.s2' })
      .mockResolvedValueOnce({ sales: [olderSale], hasMore: false, nextCursor: null });
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'السجل' }));

    fireEvent.click(await screen.findByRole('button', { name: 'حمّل المزيد' }));

    expect(await screen.findByText(/باقة قديمة ·/)).toBeInTheDocument();
    expect(screen.getByText(/باقة شهرية ·/)).toBeInTheDocument();
    expect(garageService.getMyPackageSales).toHaveBeenNthCalledWith(2, '2000.s2');
    expect(screen.queryByRole('button', { name: 'حمّل المزيد' })).not.toBeInTheDocument();
  });

  it('shows an offline retry message without requesting another page', async () => {
    mockOnline.current = false;
    vi.mocked(garageService.getMyPackageSales).mockResolvedValue({
      sales,
      hasMore: true,
      nextCursor: '2000.s2',
    });
    renderView();
    fireEvent.click(screen.getByRole('tab', { name: 'السجل' }));

    fireEvent.click(await screen.findByRole('button', { name: 'حمّل المزيد' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('انت أوفلاين. وصّل الإنترنت وحاول تاني.');
    expect(garageService.getMyPackageSales).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/باقة شهرية ·/)).toBeInTheDocument();
  });

  it('starts a fresh request form when the owner switches packages after sending one', async () => {
    mockConfig.current = { paymentWalletNumber: '01009876543' };
    renderView();
    await screen.findByLabelText('طلب تفعيل الباقة');
    await waitFor(() => expect(card('p3')).toHaveAttribute('aria-pressed', 'true'));

    fireEvent.change(screen.getByLabelText('رقم الموبايل اللي حولت منه'), { target: { value: '01012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال الطلب للإدارة' }));
    expect(await screen.findByLabelText('تم إرسال طلب التفعيل')).toBeInTheDocument();

    // Switching packages must NOT keep the old confirmation: the new
    // selection needs its own form, its own sender-phone input, and its own
    // request — the sent request belongs to the package it was sent for.
    fireEvent.click(card('p1'));

    expect(await screen.findByLabelText('طلب تفعيل الباقة')).toBeInTheDocument();
    expect(screen.queryByLabelText('تم إرسال طلب التفعيل')).not.toBeInTheDocument();
    expect(screen.getByLabelText('رقم الموبايل اللي حولت منه')).toHaveValue('');
    expect(priceSlot()).toHaveTextContent(formatNumberAr(20));
  });
});
