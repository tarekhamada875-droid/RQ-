import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { OfflineView } from './OfflineView';

describe('OfflineView visual guide', () => {
  it('renders the bold title, the reason line, the phone guide, and the waiting pill', () => {
    render(<OfflineView />);

    expect(screen.getByRole('heading', { level: 1, name: 'افتح بيانات الهاتف' })).toBeInTheDocument();
    expect(screen.getByText('انقطع الاتصال بالإنترنت')).toBeInTheDocument();
    expect(screen.getByText('في انتظار تشغيل الإنترنت...')).toBeInTheDocument();

    // The phone stage is the single visual element between them.
    expect(document.querySelector('.offline-phone-stage')).toBeInTheDocument();
    expect(document.querySelector('.offline-shade-grid')).toBeInTheDocument();
    expect(document.querySelector('.offline-qs-data-btn')).toBeInTheDocument();
    expect(document.querySelector('.offline-finger')).toBeInTheDocument();
    expect(document.querySelector('.offline-nav')).toBeInTheDocument();

    // No legacy subtitle paragraphs, no status line beyond the pill.
    expect(screen.queryByText(/البرنامج بيشتغل بالنت بس/)).toBeNull();
    expect(screen.queryByText(/جاري فحص الاتصال/)).toBeNull();
  });

  it('is announced as an alert and hides its decorative guide from AT', () => {
    render(<OfflineView />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.querySelector('.offline-phone-stage')).toHaveAttribute('aria-hidden', 'true');
    // The only live text is the title, the reason line, the pill, and the QS labels.
  });

  it('always renders light-mode surfaces (no theme-dependent classes)', () => {
    render(<OfflineView />);

    const guideRoot = document.querySelector('.offline-guide-root') as HTMLElement;
    expect(guideRoot.className).not.toMatch(/dark/);
    // The guide pulls its colors from the hard-coded offline-* CSS rules.
  });
});
