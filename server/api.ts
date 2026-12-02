/**
 * Canonical Fetch-native API application.
 *
 * The current Worker implementation already contains the production Hono
 * route graph. This module gives tests a stable import point without copying
 * or renaming any route. The backend is Cloudflare Workers only; there is no
 * Node HTTP adapter anymore.
 */
import { workerApp } from './cloudflareWorker';

export const api = workerApp;
export default api;
