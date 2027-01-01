import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GarageRenewalReceipt } from './GarageRenewalReceipt';
import type { GaragePackageOption } from '../../services/garageService';

const option: GaragePackageOption = { id: 'p1', name: 'Monthly', days: 30, priceEgp: 450 };

const renderReceipt = (props: Partial<Parameters<typeof GarageRenewalReceipt>[0]> = {}) =>
  render(
    <GarageRenewalReceipt
      option={option}
      walletNumber="01009876543"
      adminPhone="01055556666"
      referrer={null}
      {...props}
    />,
  );

describe('GarageRenewalReceipt', () => {
  it('shows the two approved steps and keeps the price beside حوّل', () => {
    renderReceipt();

    expect(screen.getByText('الخطوة ١')).toBeInTheDocument();
    expect(screen.getByText('الخطوة ٢')).toBeInTheDocument();
    const paymentRow = document.querySelector('[data-renewal-payment-row]');
    expect(paymentRow).toHaveTextContent('حوّل');
    expect(paymentRow).toHaveTextContent('٤٥٠');
    expect(paymentRow).toHaveTextContent('جنيه');
    expect(document.querySelector('[data-renewal-price-slot]')).toHaveTextContent('٤٥٠');
  });

  it('uses the configured wallet and keeps the phone number on its own row', () => {
    renderReceipt({ walletNumber: '01009876543' });

    const wallet = document.querySelector('[data-renewal-wallet]');
    expect(wallet).toHaveAttribute('dir', 'ltr');
    expect(wallet).toHaveTextContent('٠١٠');
    expect(wallet?.parentElement).toHaveClass('renewal-step-one');
  });

  it('preserves the international plus sign in the call link and omits WhatsApp', () => {
    renderReceipt({ adminPhone: '+20 (100) 123-4567' });

    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:+201001234567');
    expect(screen.queryByRole('link', { name: 'واتساب' })).not.toBeInTheDocument();
    expect(screen.getByText('اتصل بينا علشان نعرف رقم المحفظة اللى حولت منه مبلغ الباقة')).toBeInTheDocument();
  });

  it('uses the referrer contact before the admin contact', () => {
    renderReceipt({ referrer: { name: 'المندوب أحمد', phone: '01011112222' } });

    expect(screen.getByRole('link', { name: 'اتصال' })).toHaveAttribute('href', 'tel:01011112222');
  });

  it('shows a short fallback when no contact is configured', () => {
    renderReceipt({ adminPhone: '' });

    expect(screen.getByText('لا يوجد رقم')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'اتصال' })).not.toBeInTheDocument();
  });

  it('uses the displayed price while a flight is in progress', () => {
    renderReceipt({ displayedPrice: 200 });

    expect(document.querySelector('[data-renewal-price-slot]')).toHaveTextContent('٢٠٠');
  });
});
