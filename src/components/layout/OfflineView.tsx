import React, { memo } from 'react';

/**
 * Offline screen (owner perf plan 2026-12-01, Part 3) — a zero-dependency
 * inline-SVG + CSS visual guide for users who cannot read: a realistic
 * 2017–2020 Android phone shows the exact gesture that re-enables mobile
 * data (pull down the quick-settings shade → tap the mobile-data (⇅) tile →
 * it turns green with a ✓ badge). No external animation library, no long
 * paragraphs — the bold title, one short reason line, and the status pill.
 *
 * Always high-contrast LIGHT mode (hard-coded hex values in index.css, no
 * theme-variant classes) regardless of the app theme. All motion is
 * GPU-composited (translate3d / scale3d / opacity); the phone stage is
 * fixed-size with `contain: strict`; `will-change` is limited to the 4
 * active guide elements. The CSS lives in index.css (section "Offline
 * guide"); the pre-React splash in index.html mirrors this markup + CSS.
 *
 * The 2-second offline grace delay lives in useOnlineStatus; App.tsx swaps
 * the whole app for this screen while it is shown.
 */

const ChevronGlyph: React.FC = () => (
  <svg className="offline-chevron" width="22" height="12" viewBox="0 0 22 12" fill="none" aria-hidden="true">
    <path d="M2 2l9 8 9-8" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const WifiGlyph: React.FC = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
    <path d="M2.5 9.5a14 14 0 0 1 19 0" />
    <path d="M6 13.5a9 9 0 0 1 12 0" />
    <path d="M9.5 17a4.5 4.5 0 0 1 5 0" />
    <circle cx="12" cy="20" r="1.4" fill="currentColor" stroke="none" />
  </svg>
);

/* ⇅ — the mobile-data glyph the guide teaches (arrows up + down). */
const DataGlyph: React.FC = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 5v14" />
    <path d="M4.5 15.5L8 19l3.5-3.5" />
    <path d="M16 19V5" />
    <path d="M12.5 8.5L16 5l3.5 3.5" />
  </svg>
);

const TorchGlyph: React.FC = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 3h10l-2.5 6H9.5L7 3z" />
    <path d="M10 9v11a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1V9" />
  </svg>
);

const RotateGlyph: React.FC = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 11a8 8 0 1 0-2.3 6.3" />
    <path d="M20 5v6h-6" />
  </svg>
);

const SunGlyph: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
);

/* Yellow pointing finger with its tip at the BOTTOM-CENTER of the box. */
const FingerGlyph: React.FC = () => (
  <svg width="30" height="46" viewBox="0 0 30 46" fill="none" aria-hidden="true">
    <path
      d="M15 44c-5.5 0-9-3.4-9-8.5V22a3 3 0 0 1 6 0v-3.5a3 3 0 0 1 6 0V15a3 3 0 0 1 6 0v2.5a3 3 0 0 1 5 2.2v10.8c0 7.5-3.5 13.5-9.5 13.5z"
      fill="#f59e0b"
      stroke="#ffffff"
      strokeWidth="2.4"
    />
    <circle cx="15" cy="35" r="3.2" fill="#b45309" opacity="0.35" />
  </svg>
);

export const OfflineView: React.FC = memo(() => {
  return (
    <div
      className="offline-guide-root fixed inset-0 z-[10000] flex flex-col items-center justify-center gap-5 p-5 select-none"
      dir="rtl"
      role="alert"
    >
      <h1 className="offline-guide-title">افتح بيانات الهاتف</h1>
      <p className="offline-guide-sub">انقطع الاتصال بالإنترنت</p>

      {/* Fixed-size phone stage — contain:strict in CSS clips the shade slide. */}
      <div className="offline-phone-stage" aria-hidden="true">
        <div className="offline-phone">
          <div className="offline-speaker" />
          <div className="offline-screen">
            {/* Status bar: 4G ✕ flips to 4G ✓ when the data tile turns green */}
            <div className="offline-statusbar">
              <span className="offline-status-time">١٢:٣٠</span>
              <span className="offline-status-right">
                <span className="offline-signal-text">4G</span>
                <span className="offline-signal-x">✕</span>
                <span className="offline-signal-check">✓</span>
                <span className="offline-status-batt" />
              </span>
            </div>

            {/* App content behind the shade (static placeholder) */}
            <div className="offline-app-ph">
              <div className="offline-app-chip" />
              <div className="offline-app-chip short" />
              <div className="offline-app-chip" />
            </div>

            {/* Pull-down hint chevrons */}
            <div className="offline-chevrons">
              <ChevronGlyph />
              <ChevronGlyph />
              <ChevronGlyph />
            </div>

            {/* Classic 4-column quick-settings shade + brightness slider */}
            <div className="offline-shade">
              <div className="offline-shade-handle" />
              <div className="offline-shade-grid">
                <div className="offline-qs">
                  <span className="offline-qs-btn"><WifiGlyph /></span>
                  <span className="offline-qs-label">واي فاي</span>
                </div>
                <div className="offline-qs">
                  <span className="offline-qs-btn offline-qs-data-btn">
                    <DataGlyph />
                    <span className="offline-data-badge">✓</span>
                  </span>
                  <span className="offline-qs-label">البيانات</span>
                </div>
                <div className="offline-qs">
                  <span className="offline-qs-btn"><TorchGlyph /></span>
                  <span className="offline-qs-label">الكشاف</span>
                </div>
                <div className="offline-qs">
                  <span className="offline-qs-btn"><RotateGlyph /></span>
                  <span className="offline-qs-label">دوران</span>
                </div>
              </div>
              <div className="offline-brightness">
                <SunGlyph />
                <span className="offline-brightness-track">
                  <span className="offline-brightness-fill" />
                </span>
              </div>
            </div>

            {/* Yellow finger drags the shade down to the data tile */}
            <div className="offline-finger">
              <FingerGlyph />
            </div>

            {/* 2017–2020 Android three-button navigation */}
            <div className="offline-nav">
              <span>◁</span>
              <span>○</span>
              <span>□</span>
            </div>
          </div>
        </div>
      </div>

      {/* The only other copy on screen: the waiting status pill */}
      <div className="offline-status-pill">
        <span className="offline-status-dot" />
        <span>في انتظار تشغيل الإنترنت...</span>
      </div>
    </div>
  );
});
