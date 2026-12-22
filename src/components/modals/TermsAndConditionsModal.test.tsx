import type { ReactNode } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TermsAndConditionsModal } from './TermsAndConditionsModal';

vi.mock('../ui/FullScreenSheet', () => ({
  FullScreenSheet: ({ children }: { children: ReactNode }) => <div>{children}</div>
}));
vi.mock('../../utils/sounds', () => ({ soundManager: { play: vi.fn() } }));

describe('delegate terms', () => {
  it('describes only the fixed 50 EGP per 400 EGP spending bonus', () => {
    const { container } = render(<TermsAndConditionsModal audience="delegate" onClose={vi.fn()} />);
    const text = container.textContent ?? '';

    expect(text).toContain('٥٠ ج.م');
    expect(text).toContain('٤٠٠ ج.م');
    expect(text).not.toContain('١٠٠ ج.م');
    expect(text).not.toContain('٥٠٠ ج.م');
    expect(text).not.toContain('٣٠ يومًا');
  });
});
