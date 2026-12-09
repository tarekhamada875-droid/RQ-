/**
 * Tier 2 live-room cross-boundary contracts (PR C): the server's broadcast
 * shape and the client's parser must never drift, and the wiring that makes
 * the loop possible (DO class export, wrangler bindings + migration, CSP,
 * truth-anchor poll) is pinned here. If any side changes its shape alone,
 * this file fails the build instead of silently killing the live path.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCheckInLiveEvent, buildCheckOutLiveEvent } from '../../server/workerLiveRoom';
import { applyLiveEventToGarage } from '../services/garageLiveService';
import type { Garage } from '../types';

const ROOT = join(__dirname, '..', '..');

describe('live event shape — server broadcast ↔ client parser', () => {
  const garage = {
    id: 'g1',
    carsInside: 5,
    todayCount: 9,
    todayRevenue: 100,
    totalRevenue: 500
  } as unknown as Garage;

  it('a server check-in event patches the client garage state untouched', () => {
    const serverEvent = buildCheckInLiveEvent('g1', {
      carsInside: 6,
      dailyCount: 10,
      vehicle: { plateNumber: 'س ع د 123', type: 'hourly', entryTime: '2026-12-09T10:00:00.000Z', isSubscriber: false }
    }, 1_000);
    const clientPatch = applyLiveEventToGarage(garage, serverEvent as any);
    expect(clientPatch).toMatchObject({ carsInside: 6, todayCount: 10, _liveEventAt: serverEvent.at });
  });

  it('a server check-out event patches revenue counters untouched', () => {
    const serverEvent = buildCheckOutLiveEvent('g1', {
      carsInside: 4,
      todayRevenue: 125,
      todayCount: 9,
      cost: 25
    }, 2_000);
    const clientPatch = applyLiveEventToGarage(garage, serverEvent as any);
    expect(clientPatch).toMatchObject({ carsInside: 4, todayRevenue: 125, todayCount: 9 });
  });

  it('events survive a JSON round trip (the actual WS wire)', () => {
    const serverEvent = buildCheckInLiveEvent('g1', { carsInside: 7, dailyCount: 11 }, 3_000);
    const wire = JSON.parse(JSON.stringify(serverEvent));
    expect(applyLiveEventToGarage(garage, wire)).toMatchObject({ carsInside: 7, todayCount: 11 });
  });
});

describe('live-room wiring pins', () => {
  const worker = readFileSync(join(ROOT, 'server', 'cloudflareWorker.ts'), 'utf8');
  const devConfig = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  const deployConfig = readFileSync(join(ROOT, 'wrangler.deploy.toml'), 'utf8');
  const headers = readFileSync(join(ROOT, 'public', '_headers'), 'utf8');
  const garageService = readFileSync(join(ROOT, 'src', 'services', 'garageService.ts'), 'utf8');

  it('the Worker exports the GarageLiveRoomDurableObject class', () => {
    expect(worker).toContain("export { GarageLiveRoomDurableObject } from './workerLiveRoom'");
  });

  it('both wrangler configs bind GARAGE_LIVE_ROOMS and declare the v2 sqlite migration', () => {
    for (const [name, content] of [['wrangler.toml', devConfig], ['wrangler.deploy.toml', deployConfig]] as const) {
      expect(content, name).toContain('name = "GARAGE_LIVE_ROOMS"');
      expect(content, name).toContain('class_name = "GarageLiveRoomDurableObject"');
      expect(content, name).toMatch(/\[\[migrations\]\][\s\S]*tag = "v2"[\s\S]*GarageLiveRoomDurableObject/);
    }
  });

  it('the Pages CSP allows the live WebSocket to the Worker origin', () => {
    expect(headers).toContain('wss://rq.tarekhamada875.workers.dev');
  });

  it('the poll stays a slow truth anchor (5 minutes) — the live room is the fast path', () => {
    expect(garageService).toContain('GARAGE_REFRESH_MS = 300_000');
  });
});
