/**
 * Structural shape of errors thrown across the client: Error instances plus
 * API errors carrying codes and response envelopes.
 */
export interface ErrorLike {
  name?: string;
  message?: string;
  code?: string;
  statusCode?: number;
  envelope?: Record<string, unknown>;
  [key: string]: unknown;
}
