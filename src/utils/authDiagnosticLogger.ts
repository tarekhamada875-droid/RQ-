/**
 * Auth & Session Diagnostic Logger
 * Traces authentication state changes and component lifecycle/renderView
 * state timing.
 *
 * Firebase erasure step 5 (2026-12): the firebase-applet-config.json import
 * and the dead verifyFirebaseAppletConfig helper are gone — the browser has
 * no Firebase configuration at all now; all data flows through the Worker API.
 */

export const logDiagnostic = (tag: string, details?: Record<string, unknown>) => {
  if (!import.meta.env?.DEV) {
    return;
  }
  const timestamp = new Date().toISOString();
  const logPrefix = `[AUTH_DIAGNOSTIC ${timestamp}] [${tag}]`;
  if (details) {
    console.log(logPrefix, JSON.stringify(details, null, 2));
  } else {
    console.log(logPrefix);
  }
};
