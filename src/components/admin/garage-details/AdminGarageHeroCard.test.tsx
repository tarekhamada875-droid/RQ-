import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AdminGarageHeroCard } from './AdminGarageHeroCard';

const garage = {
  id: 'g-1',
  name: 'جراج الاختبار',
  phone: '',
  hourlyRate: 10,
  overnightRate: 0,
  packageEndsAt: null,
  pin: '12345'
} as any;

describe('AdminGarageHeroCard rates', () => {
  it('shows the entered rates without opening the settings section', () => {
    render(<AdminGarageHeroCard garage={garage} onOpenEditPin={vi.fn()} />);
    expect(screen.getByText(/ساعة/)).toBeInTheDocument();
    expect(screen.getByText(/10/)).toBeInTheDocument();
    expect(screen.queryByText(/مبيت/)).not.toBeInTheDocument();
  });
});
