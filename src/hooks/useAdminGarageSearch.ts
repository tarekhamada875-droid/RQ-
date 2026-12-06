import { useCallback, useEffect, useRef, useState } from 'react';
import type { Garage } from '../types';
import { garageService } from '../services';

/**
 * useAdminGarageSearch (Phase 3, owner connected-audit plan)
 *
 * Server-authoritative admin garage search. The old client-side filter in
 * useAdminGarageLists only covered the pages the admin had actually loaded,
 * so a garage on an unloaded page was invisible to search. This hook debounces
 * the header search field and asks the Worker (`GET /api/garages?q=`) to run
 * nameKey + phone prefix queries over the WHOLE collection.
 *
 * Contract with the caller (AdminDashboard):
 *   - `results === null` → server search has no answer yet (or the query is
 *     below the minimum length): the UI falls back to the instant local
 *     filter over loaded pages. This is the progressive default, never a
 *     blank flash.
 *   - `results !== null` → authoritative result set from the server.
 *   - On failure the hook fails LOUD (`searchError = true`) and keeps
 *     `results === null`, so the UI shows the amber retry strip instead of
 *     silently pretending the local filter is the complete answer.
 */

const SEARCH_MIN_CHARS = 2;
const SEARCH_DEBOUNCE_MS = 250;

interface UseAdminGarageSearchResult {
  /** Server result set, or null when below minimum length / not yet answered / failed. */
  results: Garage[] | null;
  isActive: boolean;
  searchError: boolean;
  retry: () => void;
}

export function useAdminGarageSearch(adminSearch: string): UseAdminGarageSearchResult {
  const [results, setResults] = useState<Garage[] | null>(null);
  const [searchError, setSearchError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const requestVersionRef = useRef(0);

  const trimmed = adminSearch.trim();
  const isActive = trimmed.length >= SEARCH_MIN_CHARS;

  useEffect(() => {
    if (!isActive) {
      requestVersionRef.current += 1;
      setResults(null);
      setSearchError(false);
      return;
    }
    const version = ++requestVersionRef.current;
    const timer = setTimeout(async () => {
      try {
        const found = await garageService.searchAdminGarages(trimmed);
        if (requestVersionRef.current !== version) return;
        // Pending garages are never searchable (the server's nameKey range
        // query cannot compound a status filter without a new composite
        // index, so it filters them in memory and the client mirrors that).
        setResults(found.filter((garage) => garage.status !== 'pending'));
        setSearchError(false);
      } catch (err) {
        if (requestVersionRef.current !== version) return;
        console.error('[useAdminGarageSearch] server search failed:', err);
        setSearchError(true);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed, isActive, retryToken]);

  const retry = useCallback(() => setRetryToken((token) => token + 1), []);

  return { results, isActive, searchError, retry };
}
