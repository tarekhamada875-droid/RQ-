/**
 * The admin tab tree — the one map that decides where "back" goes.
 *
 * The header's back arrow, each screen's in-page back button, and the
 * phone's back handler all read the same parent for the same tab, so they
 * can never disagree (income once jumped to the wrong home).
 */
export type AdminTab =
  | 'garages' | 'packages' | 'people' | 'requests'
  | 'catalog_settings' | 'admin-pin' | 'active_sessions' | 'admin-numbers'
  | 'income';

/** The parent each tab returns to. Top-level tabs return to the garages home; settings sub-screens return to the settings hub. */
const PARENT_OF: Readonly<Record<AdminTab, AdminTab>> = {
  garages: 'garages',
  packages: 'garages',
  people: 'garages',
  requests: 'garages',
  income: 'garages',
  catalog_settings: 'garages',
  'admin-pin': 'catalog_settings',
  active_sessions: 'catalog_settings',
  'admin-numbers': 'catalog_settings',
};

export const parentTabOf = (tab: AdminTab): AdminTab => PARENT_OF[tab] ?? 'garages';

/** Top-level tabs (the tab bar). Everything else is reached from its parent. */
export const TOP_LEVEL_ADMIN_TABS: ReadonlySet<AdminTab> = new Set(
  (Object.keys(PARENT_OF) as AdminTab[]).filter((tab) => PARENT_OF[tab] === 'garages'),
);

/** Every tab the map defines is live — including sub-pages. Anything else in
    old browser storage is retired and migrates to the garages home. */
export const LIVE_ADMIN_TABS: ReadonlySet<AdminTab> = new Set(
  Object.keys(PARENT_OF) as AdminTab[],
);
