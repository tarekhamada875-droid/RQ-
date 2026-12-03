#!/usr/bin/env node
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { spawnProcessTree, stopProcessTree } from './process-tree.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const outputDir = resolve(process.env.RQ_FIXTURE_SMOKE_DIR || join(root, 'tmp/ui-fixture-smoke'));
const appPort = 4174;
const apiPort = 8787;
const projectId = 'demo-rq-ui-fixtures';
const role = process.env.RQ_FIXTURE_ROLE || 'garage';
const viewportName = process.env.RQ_FIXTURE_VIEWPORT || 'mobile';
const viewportProfiles = {
  mobile: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
};
const viewport = viewportProfiles[viewportName];
if (!viewport) throw new Error(`Unsupported RQ_FIXTURE_VIEWPORT: ${viewportName}`);
const scenarios = {
  // All roles log in through the single LoginView ('/#/admin' only sets
  // the view to admin_login; the confirm button is 'تسجيل الدخول' for
  // every role).
  garage: { pin: '52841', route: '/', loginText: 'تسجيل الدخول', expectedText: 'UI Fixture Garage', output: 'garage-mobile-authenticated' },
  admin: { pin: '47159', route: '/#/admin', loginText: 'تسجيل الدخول', expectedText: 'لوحة تحكم النظام', output: 'admin-mobile-authenticated' },
  delegate: { pin: '83614', route: '/', loginText: 'تسجيل الدخول', expectedText: 'لوحة المندوب', output: 'delegate-mobile-authenticated' },
};
const scenario = scenarios[role];
if (!scenario) throw new Error(`Unsupported RQ_FIXTURE_ROLE: ${role}`);
const emulatorEnv = {
  ...process.env,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  GCLOUD_PROJECT: projectId,
  FIREBASE_PROJECT_ID: projectId,
  FIREBASE_DATABASE_ID: '(default)',
  VITE_RQ_USE_EMULATORS: 'true',
  VITE_RQ_EMULATOR_HOST: '127.0.0.1',
  VITE_RQ_EMULATOR_PROJECT_ID: projectId,
  VITE_RQ_AUTH_EMULATOR_PORT: '9099',
  VITE_RQ_FIRESTORE_EMULATOR_PORT: '8080',
  PORT: String(appPort),
};

// Every long-running child gets its output drained and teed to a log file.
// Undrained pipes silently freeze a child once its ~64KB buffer fills; the
// teed files also serve as the E2E evidence published on failure.
function run(name, command, args, env = emulatorEnv) {
  const child = spawnProcessTree(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logStream = createWriteStream(join(outputDir, name + '.log'), { flags: 'a' });
  child.stdout?.pipe(logStream);
  child.stderr?.pipe(logStream);
  return child;
}

async function waitFor(url, timeoutMs = 60_000, logFile = null) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await sleep(200);
  }
  let tail = '';
  if (logFile) {
    try { tail = (await readFile(logFile, 'utf8')).slice(-2000); } catch {}
  }
  throw new Error(`Timed out waiting for ${url}${tail ? '\n--- process log tail ---\n' + tail : ''}`);
}

async function waitForReachable(url, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await fetch(url);
      return;
    } catch {}
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForOutput(process, pattern, timeoutMs = 60_000) {
  return new Promise((resolveOutput, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for process output: ${pattern}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (pattern.test(output)) {
        clearTimeout(timer);
        process.stdout?.removeListener('data', onData);
        process.stderr?.removeListener('data', onData);
        resolveOutput(output);
      }
    };
    process.stdout.on('data', onData);
    process.stderr.on('data', onData);
    process.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Process exited before readiness (${code}): ${output}`));
    });
  });
}

// The browser is Playwright-managed Chromium (RQ_CHROMIUM_PATH overrides the
// executable, e.g. the runner's system Google Chrome). Console, page errors,
// and /api/ responses are echoed to stdout for the smoke evidence trail.
async function launchPage() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.RQ_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
  });
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor,
    isMobile: viewport.mobile,
  });
  const page = await context.newPage();
  page.on('console', message => console.log(`[browser:${message.type()}] ${message.text()}`));
  page.on('pageerror', error => console.log(`[browser:pageerror] ${error.message}`));
  page.on('requestfailed', request => console.log(`[browser:requestfailed] ${request.failure()?.errorText} ${request.url()}`));
  page.on('response', response => {
    if (/\/api\//.test(response.url())) console.log(`[browser:api] ${response.status()} ${response.url()}`);
  });
  return { browser, page };
}

async function waitForBrowserCondition(page, expression, timeoutMs = 30_000, pollIntervalMs = 200) {
  await page.waitForFunction(expression, undefined, { timeout: timeoutMs, polling: pollIntervalMs });
}

async function evaluate(page, expression) {
  return page.evaluate(expression);
}

async function clickButtonByText(page, text) {
  const clicked = await evaluate(page, `(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === ${JSON.stringify(text)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`Could not find button: ${text}`);
}

async function clickPinDigits(page, pin) {
  for (const digit of pin) await clickButtonByText(page, digit);
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const emulator = run('emulator', 'npx', ['firebase', 'emulators:start', '--only', 'auth,firestore', '--project', projectId]);
  // Dev-only Worker route graph on Node (emulator-aware). The production bundle
  // under wrangler cannot talk to the emulators (REST client hits googleapis.com).
  const apiServer = run('api', 'npm', ['run', 'dev:api'], { ...emulatorEnv, PORT: String(apiPort) });
  // Vite ignores the PORT env that the retired Node server used to read; pass it explicitly.
  // Bind IPv4 explicitly: Vite's default host is `localhost`, which resolves to
  // ::1 on GitHub runners, so every 127.0.0.1 poll below would be refused.
  const server = run('vite', 'npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(appPort), '--strictPort']);
  let browserHandle = null;
  let page = null;
  try {
    await waitForReachable('http://127.0.0.1:8080/');
    await waitForReachable('http://127.0.0.1:9099/');
    await waitFor(`http://127.0.0.1:${apiPort}/api/health`, 60_000, join(outputDir, 'api.log'));
    const seed = run('seed', 'npm', ['run', 'ui-fixtures:seed']);
    await waitForOutput(seed, /seeded/);
    await waitFor(`http://127.0.0.1:${appPort}/`, 60_000, join(outputDir, 'vite.log'));
    const { browser, page: contextPage } = await launchPage();
    browserHandle = browser;
    page = contextPage;
    const navigation = await page.goto(`http://127.0.0.1:${appPort}${scenario.route}`, { waitUntil: 'load', timeout: 30_000 });
    console.log(`browser navigation: ${JSON.stringify({ url: navigation?.url(), status: navigation?.status() })}`);
    try {
      await waitForBrowserCondition(page, `document.querySelectorAll('button').length > 0`);
    } catch (error) {
      const diagnostic = await evaluate(page, `({ href: location.href, readyState: document.readyState, title: document.title, body: document.body?.innerText?.slice(0, 500) || '', htmlLength: document.documentElement?.outerHTML?.length || 0 })`);
      throw new Error(`${error.message}; page=${JSON.stringify(diagnostic)}`);
    }
    await sleep(2_000);
    await clickPinDigits(page, scenario.pin);
    const displayedPin = await evaluate(page, `document.body.innerText.includes(${JSON.stringify(scenario.pin)}) || document.querySelectorAll('button').length > 0`);
    if (!displayedPin) throw new Error('The five-digit fixture PIN was not displayed before login');
    const loginInteractionStartedAt = await evaluate(page, 'performance.now()');
    await clickButtonByText(page, scenario.loginText);
    try {
      await waitForBrowserCondition(page, `document.body.innerText.includes(${JSON.stringify(scenario.expectedText)})`, 45_000, 50);
    } catch (error) {
      const diagnostic = await evaluate(page, `({ href: location.href, title: document.title, body: document.body?.innerText?.slice(0, 1200) || '', localStorage: Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.includes('view') || key.includes('session') || key.includes('garage'))) })`);
      throw new Error(`${error.message}; authenticated page=${JSON.stringify(diagnostic)}`);
    }
    const loginToDashboardMs = await evaluate(page, `performance.now() - ${JSON.stringify(loginInteractionStartedAt)}`);
    await sleep(500);
    const result = await evaluate(page, `(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource');
      const apiResources = resources.filter((resource) => {
        try { return new URL(resource.name).pathname.startsWith('/api/'); } catch { return false; }
      });
      const pathOf = (resource) => {
        try { return new URL(resource.name).pathname; } catch { return resource.name; }
      };
      const diagnostics = typeof window.__RQ_FIRESTORE_LISTENER_DIAGNOSTICS__ === 'function'
        ? window.__RQ_FIRESTORE_LISTENER_DIAGNOSTICS__()
        : null;
      const activeListenersByKey = diagnostics?.activeListenersByKey ?? null;
      const firestoreListenerKeys = activeListenersByKey
        ? Object.fromEntries(Object.entries(activeListenersByKey).filter(([key]) => key !== 'system_config_worker_api'))
        : null;
      const firestoreListenerCount = firestoreListenerKeys
        ? Object.values(firestoreListenerKeys).reduce((total, count) => total + count, 0)
        : null;
      return {
        url: location.href,
        title: document.title,
        role: ${JSON.stringify(role)},
        authenticatedMarker: document.body.innerText.includes(${JSON.stringify(scenario.expectedText)}),
        domNodes: document.getElementsByTagName('*').length,
        scrollHeight: document.documentElement.scrollHeight,
        navigation: nav ? { responseEnd: nav.responseEnd, domContentLoaded: nav.domContentLoadedEventEnd, loadEvent: nav.loadEventEnd } : null,
        network: {
          completedResourceCount: resources.length,
          completedApiRequestCount: apiResources.length,
          completedApiRequests: apiResources.map((resource) => ({ path: pathOf(resource), durationMs: resource.duration, transferSize: resource.transferSize })),
          totalTransferSize: resources.reduce((total, resource) => total + (resource.transferSize || 0), 0),
        },
        firestoreListenerCount,
        firestoreListenerKeys,
        nonFirestoreTrackedSubscriptions: activeListenersByKey?.system_config_worker_api ?? null,
        listenerTrackerTelemetry: diagnostics?.telemetry ?? null,
      };
    })()`);
    result.loginToDashboardMs = loginToDashboardMs;
    if (role === 'garage' && result.firestoreListenerCount === null) {
      throw new Error('Garage fixture listener diagnostics are unavailable; refusing to record an incomplete baseline');
    }
    const outputName = scenario.output.replace('mobile', viewportName);
    await page.screenshot({ path: join(outputDir, `${outputName}.png`), type: 'png' });
    await writeFile(join(outputDir, `${outputName}.json`), `${JSON.stringify({ generatedAt: new Date().toISOString(), browser: `chromium/${browser.version()}`, viewport: { width: viewport.width, height: viewport.height }, fixture: `ui-fixture-${role}`, result }, null, 2)}\n`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (browserHandle) await browserHandle.close().catch(() => {});
    await Promise.all([server, apiServer, emulator].map(child =>
      stopProcessTree(child).catch(error => console.error(`[cleanup] ${error.message}`))
    ));
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error.stack || error); process.exit(1); });
