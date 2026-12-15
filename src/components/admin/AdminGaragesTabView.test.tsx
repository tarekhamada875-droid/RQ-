import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AdminGaragesTabView } from './AdminGaragesTabView';

// Package model (owner decision 2026-12-19): a garage with a stamped
// package expiry carries a green "باقة حتى <date>" pill in the admin
// garages list. Garages without a stamp show no pill.

const garageBase: any = {
  id: 'g-1',
  name: 'جراح العبئة 11',
  isLocked: false,
};

const renderList = (garages: any[]) =>
  render(
    <AdminGaragesTabView
      displayedGarages={garages}
      adminSearch=""
      setAdminSearch={vi.fn()}
      onSelectGarage={vi.fn()}
      onOpenAddGarage={vi.fn()}
    />,
  );

describe('AdminGaragesTabView package badge', () => {
  it('marks garages with a stamped package expiry, showing the date', () => {
    renderList([{ ...garageBase, packageEndsAt: '2030-01-15T00:00:00.000Z' }]);
    expect(screen.getByText(/باقة حتى/)).toBeInTheDocument();
  });

  it('shows no badge for garages without a package stamp', () => {
    renderList([garageBase]);
    expect(screen.queryByText(/باقة حتى/)).not.toBeInTheDocument();
  });
});
