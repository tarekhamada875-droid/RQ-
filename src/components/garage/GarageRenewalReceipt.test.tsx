import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GarageRenewalReceipt } from './GarageRenewalReceipt';
import type { GaragePackageOption } from '../../services/garageService';

const option: GaragePackageOption = { id: 'p1', name: 'Monthly', days: 30, priceEgp: 450 };

describe('GarageRenewalReceipt', () => {
  it('preserves the international plus sign in the dialable phone number', () => {
    render(
      <GarageRenewalReceipt
        option={option}
        walletNumber="01009876543"
        adminPhone="+20 (100) 123-4567"
        referrer={null}
        isCurrent={true}
        onReplay={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:+201001234567');
    expect(screen.getByRole('link', { name: 'واتساب' })).toHaveAttribute('href', 'https://wa.me/201001234567');
  });

  it('converts an Egyptian local number for WhatsApp', () => {
    render(
      <GarageRenewalReceipt
        option={option}
        walletNumber="01009876543"
        adminPhone="01055556666"
        referrer={null}
        isCurrent={true}
        onReplay={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: 'واتساب' })).toHaveAttribute('href', 'https://wa.me/201055556666');
  });

  it('keeps ادفع and the price in one row and offers replay', () => {
    const onReplay = vi.fn();
    render(
      <GarageRenewalReceipt
        option={option}
        walletNumber="01009876543"
        adminPhone="01055556666"
        referrer={null}
        isCurrent={true}
        onReplay={onReplay}
      />,
    );

    const payLabel = screen.getByText('ادفع');
    const price = document.querySelector('[data-renewal-price-slot]');
    expect(payLabel.parentElement).toContainElement(price as HTMLElement);
    expect(payLabel.parentElement).toHaveClass('flex', 'items-center', 'justify-between');
    expect(price).toHaveTextContent('٤٥٠');

    fireEvent.click(screen.getByRole('button', { name: 'حركة السعر' }));
    expect(onReplay).toHaveBeenCalledTimes(1);
  });

  it('labels a selected non-current package without calling it your package', () => {
    render(
      <GarageRenewalReceipt
        option={option}
        walletNumber="01009876543"
        adminPhone="01055556666"
        referrer={null}
        isCurrent={false}
        onReplay={vi.fn()}
      />,
    );

    const receipt = screen.getByLabelText('تجديد الباقة');
    expect(receipt).toHaveTextContent('الباقة');
    expect(receipt).not.toHaveTextContent('باقتك');
  });

  it('puts the contact actions below the phone number', () => {
    render(
      <GarageRenewalReceipt
        option={option}
        walletNumber="01009876543"
        adminPhone="01055556666"
        referrer={null}
        isCurrent={true}
        onReplay={vi.fn()}
      />,
    );

    const contact = document.querySelector('[data-renewal-contact]');
    const actions = contact?.querySelector('[data-renewal-contact-actions]');
    expect(contact).toHaveTextContent('الإدارة');
    expect(contact?.lastElementChild).toBe(actions);
    expect(actions).toHaveClass('flex');
  });
});
