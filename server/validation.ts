import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { normalizeDigits } from './pinCrypto';

export interface ValidationOptions {
  min?: number;
  max?: number;
  integerOnly?: boolean;
  required?: boolean;
  allowEmptyString?: boolean;
  pattern?: RegExp;
}

export class ValidationError extends Error {
  public statusCode: ContentfulStatusCode;
  public code: string;

  constructor(message: string, code = 'INVALID_INPUT', statusCode: ContentfulStatusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const NEW_PIN_LENGTH = 5;

/**
 * Validates PINs written by current create/change flows. Login intentionally
 * does not use this helper so isolated legacy credentials remain usable while
 * they are migrated after successful verification.
 */
export function validateNewPin(val: unknown, fieldName = 'PIN'): string {
  if (val === undefined || val === null) {
    throw new ValidationError(`${fieldName} is required`, 'INVALID_PIN', 400);
  }

  const normalized = normalizeDigits(String(val).trim());

  if (!new RegExp(`^\\d{${NEW_PIN_LENGTH}}$`).test(normalized)) {
    throw new ValidationError(
      `${fieldName} must be exactly ${NEW_PIN_LENGTH} digits`,
      'INVALID_PIN',
      400
    );
  }

  return normalized;
}

export function isNewPinFormat(val: string): boolean {
  // Accept existing eight-digit credentials during login; new/change flows use validateNewPin.
  return /^\d{5}$/.test(val) || /^\d{8}$/.test(val);
}

/**
 * Validates and sanitizes a string ID (e.g. garageId, packageId, vehicleId, reqId)
 */
export function validateId(val: unknown, fieldName = 'ID', required = true): string {
  if (val === undefined || val === null || val === '') {
    if (required) {
      throw new ValidationError(`${fieldName} is required`, `${fieldName.toUpperCase()}_REQUIRED`, 400);
    }
    return '';
  }

  if (typeof val !== 'string') {
    throw new ValidationError(`Invalid ${fieldName}: must be a string`, `INVALID_${fieldName.toUpperCase()}`, 400);
  }

  const trimmed = val.trim();
  if (required && trimmed.length === 0) {
    throw new ValidationError(`${fieldName} cannot be empty`, `EMPTY_${fieldName.toUpperCase()}`, 400);
  }

  if (trimmed.length > 128) {
    throw new ValidationError(`${fieldName} exceeds maximum length of 128 characters`, `${fieldName.toUpperCase()}_TOO_LONG`, 400);
  }

  // Prevent path traversal or script injection.
  // Audit N10 (Phase 1, 2026-11-06): removed `\s` from the regex. Whitespace
  // (including newlines, tabs) in IDs caused inconsistent doc refs across
  // reads (some code paths trim, others don't) and made log analysis
  // difficult. Also a security concern: a garageId containing `\n` could
  // be used to inject log entries or confuse downstream parsers.
  const safeIdRegex = /^[a-zA-Z0-9_.:@-]+$/;
  if (!safeIdRegex.test(trimmed)) {
    throw new ValidationError(`Invalid characters in ${fieldName}`, `INVALID_CHARS_${fieldName.toUpperCase()}`, 400);
  }

  return trimmed;
}

/**
 * Validates numeric values (amounts, counts, prices, durations)
 */
export function validateNumber(
  val: unknown,
  fieldName = 'Amount',
  options: ValidationOptions = {}
): number {
  const { min = 0, max = 10000000, integerOnly = false, required = true } = options;

  if (val === undefined || val === null || val === '') {
    if (required) {
      throw new ValidationError(`${fieldName} is required`, `${fieldName.toUpperCase()}_REQUIRED`, 400);
    }
    return 0;
  }

  // Reject objects, arrays, booleans
  if (typeof val !== 'number' && typeof val !== 'string') {
    throw new ValidationError(`Invalid ${fieldName}: must be a number`, `INVALID_${fieldName.toUpperCase()}`, 400);
  }

  const parsed = Number(val);

  if (isNaN(parsed) || !isFinite(parsed)) {
    throw new ValidationError(`Invalid ${fieldName}: must be a finite number`, `INVALID_${fieldName.toUpperCase()}`, 400);
  }

  if (integerOnly && !Number.isInteger(parsed)) {
    throw new ValidationError(`${fieldName} must be an integer`, `INTEGER_REQUIRED_${fieldName.toUpperCase()}`, 400);
  }

  if (parsed < min) {
    throw new ValidationError(`${fieldName} cannot be less than ${min}`, `${fieldName.toUpperCase()}_TOO_LOW`, 400);
  }

  if (parsed > max) {
    throw new ValidationError(`${fieldName} cannot exceed ${max}`, `${fieldName.toUpperCase()}_TOO_HIGH`, 400);
  }

  // Round floats to 2 decimal places max for money/currency
  return Math.round(parsed * 100) / 100;
}

/**
 * Validates text strings (names, notes, descriptions)
 */
export function validateString(
  val: unknown,
  fieldName = 'String',
  options: ValidationOptions = {}
): string {
  const { min = 0, max = 256, required = false, allowEmptyString = true, pattern } = options;

  if (val === undefined || val === null) {
    if (required) {
      throw new ValidationError(`${fieldName} is required`, `${fieldName.toUpperCase()}_REQUIRED`, 400);
    }
    return '';
  }

  if (typeof val !== 'string') {
    throw new ValidationError(`Invalid ${fieldName}: must be a string`, `INVALID_${fieldName.toUpperCase()}`, 400);
  }

  const trimmed = val.trim();

  if (required && trimmed.length === 0 && !allowEmptyString) {
    throw new ValidationError(`${fieldName} cannot be empty`, `EMPTY_${fieldName.toUpperCase()}`, 400);
  }

  if (trimmed.length < min) {
    throw new ValidationError(`${fieldName} must be at least ${min} characters`, `${fieldName.toUpperCase()}_TOO_SHORT`, 400);
  }

  if (trimmed.length > max) {
    throw new ValidationError(`${fieldName} exceeds maximum length of ${max} characters`, `${fieldName.toUpperCase()}_TOO_LONG`, 400);
  }

  if (pattern && !pattern.test(trimmed)) {
    throw new ValidationError(`Invalid format for ${fieldName}`, `INVALID_FORMAT_${fieldName.toUpperCase()}`, 400);
  }

  return trimmed;
}

/**
 * Validates subscriber date keys and guarantees a non-negative date range.
 * Date-only values are interpreted as calendar dates, not server-local times.
 */
export function validateDateRange(startDate: unknown, endDate: unknown, fieldPrefix = 'subscriber'): { startDate: string; endDate: string } {
  const start = validateString(startDate, `${fieldPrefix} start date`, { required: true, allowEmptyString: false, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  const end = validateString(endDate, `${fieldPrefix} end date`, { required: true, allowEmptyString: false, pattern: /^\d{4}-\d{2}-\d{2}$/ });

  const parseDateKey = (value: string) => {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
  };

  const parsedStart = parseDateKey(start);
  const parsedEnd = parseDateKey(end);
  if (!parsedStart || !parsedEnd) {
    throw new ValidationError('Subscriber dates must be valid calendar dates', 'INVALID_SUBSCRIBER_DATES', 400);
  }
  if (parsedEnd.getTime() < parsedStart.getTime()) {
    throw new ValidationError('Subscriber end date cannot be before start date', 'INVALID_SUBSCRIBER_DATE_RANGE', 400);
  }

  return { startDate: start, endDate: end };
}

/**
 * Normalizes plate characters into canonical format (letters first, then numbers, Arabic digits to English, standardized Alef/Yeh).
 */
export function normalizePlateRaw(val: string): string {
  if (!val) return '';
  const digitsNormalized = String(val)
    .replace(/[٠۰]/g, '0')
    .replace(/[١۱]/g, '1')
    .replace(/[٢۲]/g, '2')
    .replace(/[٣۳]/g, '3')
    .replace(/[٤۴]/g, '4')
    .replace(/[٥۵]/g, '5')
    .replace(/[٦۶]/g, '6')
    .replace(/[٧۷]/g, '7')
    .replace(/[٨۸]/g, '8')
    .replace(/[٩۹]/g, '9')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و');

  let letters = '';
  let numbers = '';
  for (let i = 0; i < digitsNormalized.length; i++) {
    const char = digitsNormalized[i];
    if (char >= '0' && char <= '9') {
      if (numbers.length < 4) numbers += char;
    } else if ((char >= '\u0621' && char <= '\u064A') || (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z')) {
      if (letters.length < 4) letters += char.toUpperCase();
    }
  }

  return letters + numbers;
}

/**
 * Validates vehicle plate input
 */
export function validatePlate(val: unknown, fieldName = 'Plate Number'): { plateNumber: string; plateRaw: string } {
  const str = validateString(val, fieldName, { required: true, min: 1, max: 64 });
  // Strip non-printable characters or script tags
  const cleanStr = str.replace(/[<>'"]/g, '').trim();
  
  // plateRaw uses canonical normalized plate format (letters + numbers)
  const plateRaw = normalizePlateRaw(cleanStr) || cleanStr.replace(/\s+/g, '');
  if (!plateRaw) {
    throw new ValidationError('Plate number cannot be blank', 'INVALID_PLATE', 400);
  }

  return { plateNumber: cleanStr, plateRaw };
}

/**
 * Sanitizes request payload by checking and keeping allowed keys only.
 * Throws an error if disallowed unknown keys are injected and rejectUnknown = true.
 */
export function sanitizePayload<T extends Record<string, unknown>>(
  body: unknown,
  allowedKeys: string[],
  rejectUnknown = true
): Partial<T> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object', 'INVALID_BODY', 400);
  }

  const record = body as Record<string, unknown>;
  const bodyKeys = Object.keys(record);

  if (rejectUnknown) {
    const unknownKeys = bodyKeys.filter(k => !allowedKeys.includes(k));
    if (unknownKeys.length > 0) {
      throw new ValidationError(
        `Unexpected field(s) in request body: ${unknownKeys.join(', ')}`,
        'UNKNOWN_FIELDS_REJECTED',
        400
      );
    }
  }

  const sanitized: Partial<T> = {};
  for (const key of allowedKeys) {
    if (record[key] !== undefined) {
      (sanitized as Record<string, unknown>)[key] = record[key];
    }
  }

  return sanitized;
}

/**
 * Validates optional Idempotency Key
 */
export function validateIdempotencyKey(key: unknown): string | null {
  if (!key) return null;
  if (typeof key !== 'string') {
    throw new ValidationError('Idempotency key must be a string', 'INVALID_IDEMPOTENCY_KEY', 400);
  }
  const trimmed = key.trim();
  if (trimmed.length < 8 || trimmed.length > 128) {
    throw new ValidationError('Idempotency key must be between 8 and 128 characters', 'INVALID_IDEMPOTENCY_KEY_LENGTH', 400);
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new ValidationError('Idempotency key contains invalid characters', 'INVALID_IDEMPOTENCY_KEY_CHARS', 400);
  }
  return trimmed;
}

/**
 * Validates a client-supplied session ID.
 *
 * Session IDs are generated client-side (crypto.randomUUID preferred, with
 * 'sess_' and 'fallback_session_' prefixes as legacy/fallback formats). The
 * server rejects predictable or malformed values to prevent session fixation.
 * Accepts any alphanumeric + hyphen/underscore string between 8 and 128 chars.
 */
export function isValidSessionId(sid: unknown): boolean {
  if (typeof sid !== 'string') return false;
  const trimmed = sid.trim();
  if (trimmed.length < 8 || trimmed.length > 128) return false;
  // Reject values containing whitespace, path separators, or control chars.
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return false;
  return true;
}


