import { describe, expect, it } from 'vitest';
import { LIVE_ADMIN_TABS, parentTabOf, TOP_LEVEL_ADMIN_TABS } from './adminTabs';

describe('admin numbers subpage navigation', () => {
  it('returns to the settings hub', () => {
    expect(parentTabOf('admin-numbers')).toBe('catalog_settings');
  });

  it('is a live subpage but not a top-level tab', () => {
    expect(LIVE_ADMIN_TABS.has('admin-numbers')).toBe(true);
    expect(TOP_LEVEL_ADMIN_TABS.has('admin-numbers')).toBe(false);
  });
});
