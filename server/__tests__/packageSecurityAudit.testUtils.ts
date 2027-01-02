import { beforeEach, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';
import { firstRow } from '../db/repos/rows';
import {
  activatePackageDoor,
  approveGaragePaymentRequestDoor,
  createGaragePaymentRequestDoor,
  decodePackageSalesCursor,
  listGaragePackageSalesD1,
  listPackageSalesD1,
  rejectGaragePaymentRequestDoor,
  savePackageCatalogD1,
} from '../db/writePort/packageWrites';

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const ACTOR = { actorUid: 'admin-1', actorRole: 'admin' as const };

export let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'approved', createdByDelegateId: 'd1', createdAt: 1, updatedAt: 1 });
  await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 },
  ]);
});

export async function garageEndsAt(): Promise<number> {
  const row = await firstRow(db, 'SELECT packageEndsAt FROM garages WHERE id = ?', 'g1');
  return Number(row?.packageEndsAt ?? 0);
}

export async function saleCount(): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?', 'g1');
  return Number(row?.n ?? 0);
}

export async function pendingRequestCount(garageId = 'g1', packageId = 'pkg_30'): Promise<number> {
  const row = await firstRow(
    db,
    "SELECT COUNT(*) AS n FROM garage_package_requests WHERE garageId = ? AND packageId = ? AND status = 'pending'",
    garageId, packageId
  );
  return Number(row?.n ?? 0);
}

export async function requestStatus(id: string): Promise<string> {
  const row = await firstRow(db, 'SELECT status FROM garage_package_requests WHERE id = ?', id);
  return String(row?.status ?? '');
}

export function createApproveHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'get') routes.set(`GET ${path}`, handler);
      if (method === 'post') routes.set(`POST ${path}`, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async postApprove(requestId: string, headers: Record<string, string> = {}) {
      const handler = routes.get('POST /api/admin/package-requests/:id/approve');
      if (!handler) throw new Error('approve route not registered');
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined),
        req: {
          param: (key: string) => (key === 'id' ? requestId : undefined),
          header: (name: string) => headers[name.toLowerCase()],
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}


export async function insertSale(db: TestD1, id: string, createdAt: number, garageId = 'g1', delegateId: string | null = null): Promise<void> {
  await db.prepare(
    `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, garageId, delegateId, 'pkg_30', 'p', 30, 450, createdAt).run();
}

// Minimal GET harness for the package routes (the approve harness only does POST).
export function createGetHarness(role: string, uid: string, entityId?: string) {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'get') routes.set(path, handler);
      if (method === 'post') routes.set(path, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async get(path: string, query: Record<string, string> = {}) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      return handler({
        env: { DB: db },
        // Production shape: `uid` is the device bootstrap identity and is DIFFERENT
        // from the entity doc id, which lives in `entityId` (session index).
        get: (key: string) => (key === 'user' ? { role, uid, garageId: role === 'garage' ? (entityId ?? uid) : null, entityId: entityId ?? uid } : undefined),
        req: { query: (key: string) => query[key] },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
    async post(path: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}, roleOverride?: { role: string; uid: string; entityId?: string }) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      const session = roleOverride ?? { role, uid, entityId: entityId ?? uid };
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { ...session, garageId: session.role === 'garage' ? session.entityId : null } : undefined),
        req: {
          json: async () => body,
          header: (name: string) => headers[name.toLowerCase()],
          param: () => undefined,
          query: () => undefined,
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}


/** POST harness for /api/admin/activate-package. */
export function createPostHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'post') routes.set(path, handler);
      if (method === 'get') routes.set(path, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async postActivate(body: Record<string, unknown>, headers: Record<string, string> = {}) {
      const handler = routes.get('/api/admin/activate-package');
      if (!handler) throw new Error('activate route not registered');
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined),
        req: {
          json: async () => body,
          header: (name: string) => headers[name.toLowerCase()],
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

export {
  activatePackageDoor,
  approveGaragePaymentRequestDoor,
  createGaragePaymentRequestDoor,
  decodePackageSalesCursor,
  firstRow,
  insertDelegate,
  insertGarage,
  listGaragePackageSalesD1,
  listPackageSalesD1,
  rejectGaragePaymentRequestDoor,
  savePackageCatalogD1,
};
