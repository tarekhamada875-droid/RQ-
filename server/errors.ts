/**
 * Structural shape of errors thrown across the Worker: Error instances plus
 * domain errors carrying codes and HTTP status hints.
 */
export interface ErrorLike {
  message?: string;
  code?: string;
  statusCode?: number;
  daysRemaining?: number;
  nextAllowedDate?: unknown;
  [key: string]: unknown;
}
