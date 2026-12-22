import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AdminGaragesTabView, garageDaysLeft } from './AdminGaragesTabView';
import { Garage } from '../../types';

// Signal design (owner pick 2026-12-20): the garages list carries no progress
// bar and no "باقة حتى <date>" pill. A garage with a stamped package expiry
// shows its exact days-left number, colored by the 1–30 day scale:
// <=7 red, <=15 orange, <=30 amber, >30 green. Garages without a stamp show
// neither number nor color.

const garageBase = {
  id: 'g-1',
  name: 'جراج العبئة 11',
  isLocked: false,
} as Garage;

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const renderList = (garages: Garage[]) =>
  render(
    <AdminGaragesTabView
      displayedGarages={garages}
      adminSearch=""
      setAdminSearch={vi.fn()}
      onSelectGarage={vi.fn()}
      onOpenAddGarage={vi.fn()}
    />,
  );

describe('AdminGaragesTabView signal row', () => {
  it.each([
    [5, 'text-red-600'],
    [12, 'text-orange-600'],
    [25, 'text-amber-600'],
    [120, 'text-emerald-600'],
  ])('shows %i days left in color %s with no progress bar', (days, colorClass) => {
    renderList([{ ...garageBase, packageEndsAt: inDays(days) }]);
    expect(screen.getByText(String(days)).className).toContain(colorClass);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows no days number for garages without a package stamp', () => {
    renderList([garageBase]);
    expect(screen.queryByText(/^\d+$/)).not.toBeInTheDocument();
    expect(garageDaysLeft(garageBase)).toBeNull();
  });

  it('shows only the rates entered for a delegate-created garage', () => {
    renderList([{ ...garageBase, hourlyRate: 10, overnightRate: 0, createdByDelegateId: 'delegate-1' }]);
    expect(screen.getByText(/ساعة/)).toBeInTheDocument();
    expect(screen.queryByText(/مبيت/)).not.toBeInTheDocument();
  });

  it('has no summary numbers row — the garages count lives in the tab bar badge', () => {
    renderList([garageBase]);
    expect(screen.queryByText('متوسط الأيام')).not.toBeInTheDocument();
    expect(screen.queryByText('تنبيه')).not.toBeInTheDocument();
  });

  it('never reports negative days for an expired stamp', () => {
    expect(garageDaysLeft({ ...garageBase, packageEndsAt: inDays(-5) })).toBe(0);
  });
});
