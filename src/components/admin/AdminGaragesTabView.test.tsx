import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { AdminGaragesTabView, garageDaysLeft } from './AdminGaragesTabView';
import { Garage } from '../../types';

// Signal design (owner pick 2026-12-17): the garages list carries no
// "باقة حتى <date>" pill anymore. A garage with a stamped package expiry
// shows its exact days-left number plus a signal bar (role=progressbar);
// garages without a stamp show neither.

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
  it('shows the exact days-left number and a signal bar for a stamped garage', () => {
    renderList([{ ...garageBase, packageEndsAt: inDays(12) }]);
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-label')).toBe('أيام متبقية: 12');
    expect(Number(bar.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
    expect(Number(bar.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(100);
    expect(within(bar.parentElement as HTMLElement).getByText('12')).toBeInTheDocument();
  });

  it('shows no days number and no bar for garages without a package stamp', () => {
    renderList([garageBase]);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(garageDaysLeft(garageBase)).toBeNull();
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
