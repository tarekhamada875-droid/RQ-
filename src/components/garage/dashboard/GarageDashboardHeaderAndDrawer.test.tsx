import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { GarageDashboardHeaderAndDrawer } from './GarageDashboardHeaderAndDrawer';

const makeProps = () => ({
  garage: { id: 'garage-1', name: 'Test Garage', hasMonthlySubscribers: true } as any,
  isInputFocused: false,
  isMenuOpen: false,
  setIsMenuOpen: vi.fn(),
  visibleAnnouncement: null,
  onOpenAnnouncement: vi.fn(),
  expiringSubscribersCount: 2,
  onNavigateOverlay: vi.fn(),
  onLogout: vi.fn(),
});

describe('GarageDashboardHeaderAndDrawer icon actions', () => {
  it('names the menu toggle by its current action and keeps menu callbacks intact', () => {
    const props = makeProps();
    const { rerender } = render(<GarageDashboardHeaderAndDrawer {...props} />);

    fireEvent.click(screen.getByRole('button', { name: 'فتح القائمة' }));
    expect(props.setIsMenuOpen).toHaveBeenCalledWith(true);

    rerender(<GarageDashboardHeaderAndDrawer {...props} isMenuOpen />);
    const closeButtons = screen.getAllByRole('button', { name: 'إغلاق القائمة' });
    expect(closeButtons).toHaveLength(2);
    screen.getAllByRole('button').forEach((button) => expect(button).toHaveAccessibleName());

    fireEvent.click(closeButtons[1]);
    expect(props.setIsMenuOpen).toHaveBeenCalledWith(false);
  });

  it('keeps the retired package-charge action hidden for garage owners', () => {
    const props = makeProps();
    render(<GarageDashboardHeaderAndDrawer {...props} isMenuOpen />);

    // Garage owners get a view-only packages page — never a charge action.
    expect(screen.queryByRole('button', { name: /شحن/ })).not.toBeInTheDocument();
  });

  it('hides garage logout while offline and restores it online', () => {
    const props = makeProps();
    const { rerender } = render(<GarageDashboardHeaderAndDrawer {...props} isMenuOpen isOnline={false} />);
    expect(screen.queryByRole('button', { name: 'تسجيل الخروج' })).not.toBeInTheDocument();

    rerender(<GarageDashboardHeaderAndDrawer {...props} isMenuOpen isOnline />);
    expect(screen.getByRole('button', { name: 'تسجيل الخروج' })).toBeInTheDocument();
  });

  it('shows the packages action', () => {
    const props = makeProps();
    render(<GarageDashboardHeaderAndDrawer {...props} isMenuOpen />);

    expect(screen.getByRole('button', { name: 'الباقات' })).toBeInTheDocument();
  });
});
