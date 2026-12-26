import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const failures: string[] = [];
const fail = (message: string) => failures.push(message);

const wranglerConfig = resolve(root, 'wrangler.toml');
if (!existsSync(wranglerConfig) || statSync(wranglerConfig).size === 0) {
  fail('wrangler.toml must exist and be non-empty for Cloudflare Worker deployment.');
} else {
  const content = readFileSync(wranglerConfig, 'utf8');
  if (!content.includes('name = "rq-backend"') && !content.includes('name = "rq"')) fail('wrangler.toml must declare name = "rq-backend" or "rq".');
  if (!content.includes('main = "server/cloudflareWorker.ts"')) fail('wrangler.toml must point to server/cloudflareWorker.ts.');
  if (!content.includes('"nodejs_compat"')) fail('wrangler.toml must enable nodejs_compat.');
}

const deployConfig = resolve(root, 'wrangler.deploy.toml');
if (!existsSync(deployConfig)) {
  fail('wrangler.deploy.toml must exist — it is the config production deploys use.');
} else {
  const deployContent = readFileSync(deployConfig, 'utf8');
  if (!deployContent.includes('main = "dist/worker.js"')) fail('wrangler.deploy.toml must deploy the built bundle: main = "dist/worker.js".');
  if (!deployContent.includes('crons = [')) fail('wrangler.deploy.toml must declare the maintenance cron (crons = [...]).');
  if (!deployContent.includes('PIN_RATE_LIMITER')) fail('wrangler.deploy.toml must keep the PIN_RATE_LIMITER Durable Object binding.');
}

// Rhythm-audit fix (2026-11-21): the shared [vars] are duplicated by hand
// across the dev and deploy configs, and nothing compared them — a one-file
// edit (e.g. ALLOWED_ORIGINS) would silently diverge dev from production.
// Every var defined in wrangler.toml must exist with the identical value in
// wrangler.deploy.toml (deploy may define extra operational vars, which the
// deploy-critical pins above already guard).
function parseWranglerVars(content: string): Map<string, string> {
  const vars = new Map<string, string>();
  const section = content.match(/^\[vars\]\s*$/m);
  if (!section || section.index === undefined) return vars;
  const start = section.index + section[0].length;
  const rest = content.slice(start);
  const nextSection = rest.search(/^\[/m);
  const body = nextSection === -1 ? rest : rest.slice(0, nextSection);
  for (const line of body.split('\n')) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"(.*)"\s*$/);
    if (match) vars.set(match[1], match[2]);
  }
  return vars;
}

if (existsSync(wranglerConfig) && existsSync(deployConfig)) {
  const devVars = parseWranglerVars(readFileSync(wranglerConfig, 'utf8'));
  const deployVars = parseWranglerVars(readFileSync(deployConfig, 'utf8'));
  for (const [key, value] of devVars) {
    if (!deployVars.has(key)) fail(`wrangler.deploy.toml is missing [vars] key "${key}" that wrangler.toml defines — keep the two configs in parity.`);
    else if (deployVars.get(key) !== value) fail(`[vars] "${key}" differs between wrangler.toml and wrangler.deploy.toml — keep the two configs in parity.`);
  }
}

const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { packageManager?: string; scripts?: Record<string, string> };
if (!packageJson.packageManager?.startsWith('npm@')) fail('package.json must declare npm as the supported package manager.');
if (!packageJson.scripts?.['build:cloudflare']) fail('package.json must declare build:cloudflare script.');

for (const strayLock of ['bun.lock', 'bun.lockb', 'yarn.lock', 'pnpm-lock.yaml']) {
  if (existsSync(resolve(root, strayLock))) fail(`Secondary lockfile ${strayLock} must not exist; project is standardized on npm.`);
}

// Cloudflare-only backend (2026-12-02): the Node HTTP adapter, the Node dev
// server, and their dual-runtime parity layer were deliberately removed. These
// guards keep them from silently returning. Sanctioned exception: the dev-only
// emulator harness tools/local-api-server.ts (npm run dev:api) runs the Worker
// route graph under Node for E2E tests and local development; it must never
// gain production or deployment duties.
for (const retiredArtifact of ['server.ts', 'server/nodeAdapter.ts', 'server/nodeAdapter.test.ts']) {
  if (existsSync(resolve(root, retiredArtifact))) fail(`Retired Node runtime artifact must not return: ${retiredArtifact}. The backend is Cloudflare Workers only.`);
}
const devScript = packageJson.scripts?.['dev'] ?? '';
if (/(^|\s)tsx\s+server\.ts/.test(devScript)) fail('package.json "dev" must not run the retired Node server (tsx server.ts); it is the Vite frontend dev server.');

const allowedRootMarkdown = new Set(['README.md', 'AGENTS.md', 'CONTRIBUTING.md']);
for (const entry of readdirSync(root)) {
  if (entry.endsWith('.md') && !allowedRootMarkdown.has(entry)) {
    fail(`Root-level Markdown is not allowed: ${entry}. Add durable guidance to the canonical docs/ files instead.`);
  }
}

const docsRoot = resolve(root, 'docs');
const allowedDocsMarkdown = new Set([
  'OPERATIONS.md',
  'PROJECT.md',
  'RELEASES.md',
  'SECURITY.md',
]);
if (existsSync(docsRoot)) {
  for (const entry of readdirSync(docsRoot)) {
    if (entry.endsWith('.md') && !allowedDocsMarkdown.has(entry)) {
      fail(`Unapproved docs/ Markdown is not allowed: ${entry}. Consolidate it into the canonical documents.`);
    }
  }
}

for (const forbiddenDoc of [
  'PROJECT_WORKING_AGREEMENT.md',
  'PROJECT_ENGINEERING_KNOWLEDGE.md',
  'RQ_HANDOFF.md',
  'BUSINESS_LOGIC_FIX_PLAN.md',
  'BRANCHING_AND_RELEASES.md',
  'OPERATION_TRAIL_GUIDE.md',
  'security_spec.md',
]) {
  if (existsSync(resolve(root, forbiddenDoc))) fail(`Duplicate or retired documentation file must not return: ${forbiddenDoc}.`);
}

for (const requiredDoc of ['README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'docs/PROJECT.md', 'docs/SECURITY.md', 'docs/RELEASES.md', 'docs/OPERATIONS.md']) {
  if (!existsSync(resolve(root, requiredDoc))) fail(`Required canonical document is missing: ${requiredDoc}.`);
}

// Bloat guard (2026-12-26): the codebase must stay fast to read, understand,
// and change — anyone should be able to take it over safely. A file far past
// the cap is a monster file: it hides decisions, resists review, and invites
// regressions. New source and test files must respect the cap. The handful of
// pre-existing over-cap files are grandfathered at their exact size when this
// guard landed: they may shrink freely (then update or drop the pin), but
// growing one line past the pin fails the gate, and a stale pin (file deleted
// or renamed) must be cleaned up.
const SOURCE_FILE_LINE_CAP = 500;
const TEST_FILE_LINE_CAP = 500;
const grandfatheredLines: Record<string, number> = {
  'server/db/writePort/packageWrites.ts': 682,
  'src/components/garage/RegistrationCard.tsx': 590,
  'src/components/garage/RegistrationCard.test.tsx': 1085,
  'src/hooks/useGarageSync.test.tsx': 714,
  'src/__tests__/cloudflareWorkerGarageRoutes.test.ts': 698,
  'server/__tests__/packageSecurityAudit.test.ts': 518,
};

function walkCountedFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = resolve(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walkCountedFiles(path));
    else if (/\.(ts|tsx|mjs)$/.test(entry)) out.push(path);
  }
  return out;
}

const seenPins = new Set<string>();
for (const countedRoot of ['src', 'server', 'shared', 'tools']) {
  const dir = resolve(root, countedRoot);
  if (!existsSync(dir)) continue;
  for (const file of walkCountedFiles(dir)) {
    const rel = relative(root, file).replaceAll('\\', '/');
    const lines = readFileSync(file, 'utf8').split('\n').length;
    const isTest = /\.(test|spec)\.(ts|tsx|mjs)$/.test(rel) || rel.includes('__tests__');
    const pin = grandfatheredLines[rel];
    if (pin !== undefined) {
      seenPins.add(rel);
      if (lines > pin) fail(`${rel} grew to ${lines} lines (grandfathered pin is ${pin}). Shrink it back, or split it and lower the pin.`);
    } else if (lines > (isTest ? TEST_FILE_LINE_CAP : SOURCE_FILE_LINE_CAP)) {
      fail(`${rel} is ${lines} lines (cap is ${isTest ? TEST_FILE_LINE_CAP : SOURCE_FILE_LINE_CAP} for ${isTest ? 'test' : 'source'} files). Split it into focused modules instead of growing a monster file.`);
    }
  }
}
for (const pinned of Object.keys(grandfatheredLines)) {
  if (!seenPins.has(pinned)) fail(`Grandfathered size pin is stale (file missing or renamed): ${pinned}. Remove or update the pin.`);
}

if (failures.length > 0) {
  console.error('Maintainability check failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log('Maintainability check passed.');
console.log('- Cloudflare Worker deployment configuration: valid');
console.log('- Cloudflare frontend remains a separate deployment');
console.log('- npm package-manager declaration: valid');
console.log('- canonical documentation set: present');