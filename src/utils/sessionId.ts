import { normalizeSessionId } from '../../shared/domain/sessionId';
import {
  CANONICAL_SESSION_ID_STORAGE_KEY,
  LEGACY_APP_SESSION_ID_STORAGE_KEY,
  LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY,
} from './storageKeys';

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'sess_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
}

export function getCanonicalSessionId(): string {
  if (typeof window === 'undefined') return 'server_session';
  try {
    let sessionId = normalizeSessionId(localStorage.getItem(CANONICAL_SESSION_ID_STORAGE_KEY));
    if (!sessionId) {
      sessionId = normalizeSessionId(localStorage.getItem(LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY));
    }
    if (!sessionId) {
      sessionId = normalizeSessionId(localStorage.getItem(LEGACY_APP_SESSION_ID_STORAGE_KEY));
    }
    if (!sessionId) sessionId = createSessionId();
    localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, sessionId);
    return sessionId;
  } catch {
    return 'fallback_session_' + Date.now();
  }
}
