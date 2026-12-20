/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AdminGaragePackageCharge } from './AdminGaragePackageCharge';
import type { Garage } from '../../../types';
import type { PackageDefLike } from '../../../services/adminBillingService';

const billingMocks = vi.hoisted(() => ({
  getPackages: vi.fn(),
  getGarageSales: vi.fn(),
  adminActivatePackage: vi.fn(),
}));

vi.mock('../../../services/adminBillingService', () => ({
  adminBillingService: billingMocks,
}));

vi.mock('../../../hooks/toast', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

const garage = { id: 'g-1' } as Garage;

const pkg = (id: string, name: string, days: number, priceEgp: number): PackageDefLike => ({
  id,
  name,
  days,
  priceEgp,
  availableToDelegates: true,
});

const daily = pkg('p1', 'باقة يومية', 1, 20);
const weekly = pkg('p2', 'باقة أسبوعية', 7, 100);
const monthly = pkg('p3', 'باقة شهرية', 30, 450);
const quarterly = pkg('p4', 'باقة ربع سنوية', 90, 1200);
const yearly = pkg('p5', 'باقة سنوية', 365, 4500);

const renderCharge = () =>
  render(<AdminGaragePackageCharge garage={garage} onCharged={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  billingMocks.getGarageSales.mockResolvedValue([]);
});

describe('AdminGaragePackageCharge catalog list', () => {
  it('hides the "more packages" toggle when the quick row already shows the whole catalog', async () => {
    billingMocks.getPackages.mockResolvedValue([daily, weekly, monthly]);
    renderCharge();

    expect(await screen.findByText('باقة يومية')).toBeInTheDocument();
    expect(screen.getByText('باقة أسبوعية')).toBeInTheDocument();
    expect(screen.getByText('باقة شهرية')).toBeInTheDocument();
    expect(screen.queryByText('باقات تانية من الكتالوج')).not.toBeInTheDocument();
  });

  it('lists only the extra packages when the catalog has more than the quick three', async () => {
    billingMocks.getPackages.mockResolvedValue([daily, weekly, monthly, quarterly, yearly]);
    renderCharge();

    expect(await screen.findByText('باقات تانية من الكتالوج')).toBeInTheDocument();
    expect(screen.queryByText('باقة سنوية')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('باقات تانية من الكتالوج'));

    expect(screen.getByText('باقة ربع سنوية')).toBeInTheDocument();
    expect(screen.getByText('باقة سنوية')).toBeInTheDocument();
    // The quick three are not duplicated inside the expanded list.
    expect(screen.getAllByText('باقة يومية')).toHaveLength(1);
    expect(screen.getAllByText('باقة أسبوعية')).toHaveLength(1);
    expect(screen.getAllByText('باقة شهرية')).toHaveLength(1);
  });
});
