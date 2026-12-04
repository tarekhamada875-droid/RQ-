import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SmartActionPrompt } from './SmartActionPrompt';

describe('SmartActionPrompt depleted-balance card (v3 no-icon minimal)', () => {
  it('renders headline + short prompt + dashed wallet number (no warning icon)', () => {
    const { container } = render(<SmartActionPrompt paymentWalletNumber="01552411323" />);

    expect(screen.getByText('رصيدك خلص')).toBeInTheDocument();
    // Relatable recharge sentence at the legacy 1:1 default price —
    // Arabic-Indic digits, same rounding as the Worker's grant math.
    expect(screen.getByText('أبعت مبلغ ١٠٠ج علشان تشحن ١٠٠ سيارة')).toBeInTheDocument();
    // Hero wallet number is dashed every 3 digits for readability
    expect(screen.getByText('015-524-113-23')).toBeInTheDocument();
    // Owner directive (2026-12-04): the critical "محفظة فقط" caption sits
    // directly under the number so the money goes as a WALLET transfer.
    expect(screen.getByText('محفظة فقط')).toBeInTheDocument();
    // Owner directive (2026-12-04): the wallet icon next to the number is removed.
    expect(container.querySelector('svg.lucide-wallet, svg[class*="wallet"]')).not.toBeInTheDocument();
    // Warning triangle icon removed per owner directive (was eating space)
    expect(container.querySelector('svg.lucide-alert-triangle, svg[class*="alert-triangle"]')).not.toBeInTheDocument();
  });

  it('does not render a copy button (removed per owner directive)', () => {
    render(<SmartActionPrompt paymentWalletNumber="01552411323" />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText('نسخ')).not.toBeInTheDocument();
    expect(screen.queryByText('اضغط على الرقم لنسخه')).not.toBeInTheDocument();
  });

  it('does not render a redundant giant "0" balance number', () => {
    const { container } = render(
      <SmartActionPrompt paymentWalletNumber="01552411323" />
    );
    const monoNumbers = container.querySelectorAll('.font-mono');
    monoNumbers.forEach((node) => {
      expect(node.textContent).not.toMatch(/^0+$/);
    });
  });

  it('does not render the old long explanatory paragraph or the v2 prompt', () => {
    render(<SmartActionPrompt paymentWalletNumber="01552411323" />);
    expect(screen.queryByText(/أرسل الدفع للمحفظة دي/)).not.toBeInTheDocument();
    expect(screen.queryByText(/هيتشحن رصيدك تلقائيًا/)).not.toBeInTheDocument();
    expect(screen.queryByText(/تواصل مع الإدارة لإضافة رصيد جديد/)).not.toBeInTheDocument();
    expect(screen.queryByText('أرسل الدفع إلى')).not.toBeInTheDocument();
  });

  it('falls back to a short admin-contact line when no wallet number is configured', () => {
    render(<SmartActionPrompt />);
    expect(screen.getByText('رصيدك خلص')).toBeInTheDocument();
    expect(screen.getByText(/تواصل مع الإدارة لشحن رصيد جديد/)).toBeInTheDocument();
    // No dashed number rendered
    expect(screen.queryByText(/-/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('prices the recharge sentence at the garage effective price (owner request 2026-12-04)', () => {
    // Per-garage override 0.5 EGP/credit → 100 EGP buys 200 cars
    const { rerender } = render(
      <SmartActionPrompt paymentWalletNumber="01552411323" egpPerCredit={0.5} />,
    );
    expect(screen.getByText('أبعت مبلغ ١٠٠ج علشان تشحن ٢٠٠ سيارة')).toBeInTheDocument();

    // Override 2 EGP/credit → 100 EGP buys 50 cars
    rerender(<SmartActionPrompt paymentWalletNumber="01552411323" egpPerCredit={2} />);
    expect(screen.getByText('أبعت مبلغ ١٠٠ج علشان تشحن ٥٠ سيارة')).toBeInTheDocument();

    // Non-round price 0.75 → the exact real count (133), same rounding as the grant route
    rerender(<SmartActionPrompt paymentWalletNumber="01552411323" egpPerCredit={0.75} />);
    expect(screen.getByText('أبعت مبلغ ١٠٠ج علشان تشحن ١٣٣ سيارة')).toBeInTheDocument();

    // Missing/invalid price falls back to the 1:1 legacy default
    rerender(<SmartActionPrompt paymentWalletNumber="01552411323" egpPerCredit={undefined} />);
    expect(screen.getByText('أبعت مبلغ ١٠٠ج علشان تشحن ١٠٠ سيارة')).toBeInTheDocument();
  });

  it('trims whitespace and chunks the wallet number into 3-digit groups', () => {
    const { rerender } = render(
      <SmartActionPrompt paymentWalletNumber="  01552411323  " />
    );
    expect(screen.getByText('015-524-113-23')).toBeInTheDocument();

    // Different lengths chunk correctly
    rerender(<SmartActionPrompt paymentWalletNumber="01000" />);
    expect(screen.getByText('010-00')).toBeInTheDocument();

    rerender(<SmartActionPrompt paymentWalletNumber="1234567890" />);
    expect(screen.getByText('123-456-789-0')).toBeInTheDocument();
  });
});
