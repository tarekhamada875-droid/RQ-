import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GarageRenewalReceipt } from './GarageRenewalReceipt';

describe('GarageRenewalReceipt phone link', () => {
  it('preserves the international plus sign in the dialable phone number', () => {
    render(
      <GarageRenewalReceipt
        option={{ id: 'p1', name: 'Monthly', days: 30, priceEgp: 450 } as any}
        walletNumber="01009876543"
        adminPhone="+20 (100) 123-4567"
        referrer={null}
      />,
    );

    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:+201001234567');
  });
});
