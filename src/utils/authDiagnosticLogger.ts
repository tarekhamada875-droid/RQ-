/**
 * Auth & Session Diagnostic Logger
 * Traces authentication state changes and component lifecycle/renderView
 * state timing.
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
