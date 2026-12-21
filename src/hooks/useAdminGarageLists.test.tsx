import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useAdminGarageLists } from './useAdminGarageLists';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

// The subscription-packages view owns the 'packages' tab id. An old
// migration effect treated 'packages' as retired and bounced it back to
// 'catalog_settings', which made the packages card look dead on tap.
describe('useAdminGarageLists tab migration', () => {
  it('keeps the packages tab active when selected', () => {
    window.localStorage.setItem('app_admin_tab', 'garages');
    const { result } = renderHook(() => useAdminGarageLists([]));
    act(() => result.current.setActiveTab('packages'));
    expect(result.current.activeTab).toBe('packages');
  });

  it('still migrates genuinely retired tabs', async () => {
    window.localStorage.setItem('app_admin_tab', 'overview');
    const { result } = renderHook(() => useAdminGarageLists([]));
    await waitFor(() => expect(result.current.activeTab).toBe('garages'));
  });

  it('keeps the settings sub-pages active (regression: they bounced to garages)', async () => {
    for (const tab of ['admin-pin', 'active_sessions', 'admin-numbers'] as const) {
      window.localStorage.setItem('app_admin_tab', tab);
      const { result } = renderHook(() => useAdminGarageLists([]));
      await waitFor(() => expect(result.current.activeTab).toBe(tab));
      cleanup();
    }
  });
});
