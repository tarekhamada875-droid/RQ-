import { compareCommitSha, isGitCommitSha } from './release-smoke-contract';
import {
  isHealthyHealthBody,
  isSuccessfulHttpStatus,
  matchesExpectedVersion,
  type HealthBody
} from './release-smoke-contract';
import { runLoginSmoke } from './release-smoke-login';

const baseUrl = (process.env.SMOKE_BASE_URL || '').replace(/\/+$/, '');
const expectedVersion = (process.env.SMOKE_EXPECTED_VERSION || '').trim();
const expectedCommitSha = (process.env.SMOKE_EXPECTED_COMMIT_SHA || '').trim();
const frontendUrl = (process.env.SMOKE_FRONTEND_URL || baseUrl).replace(/\/+$/, '');
const maxAttempts = Math.max(1, Number.parseInt(process.env.SMOKE_MAX_ATTEMPTS || '12', 10) || 12);
const retryDelayMs = Math.max(1000, Number.parseInt(process.env.SMOKE_RETRY_DELAY_MS || '10000', 10) || 10000);
const adminPin = (process.env.SMOKE_ADMIN_PIN || '').trim();

const sleep = (delayMs: number) => new Promise((resolve) => setTimeout(resolve, delayMs));

if (!baseUrl) {
  console.log('[SKIP] SMOKE_BASE_URL is not configured; live smoke check was not requested.');
  process.exit(0);
}

// ITEM 2 (PR G): fail closed if the login smoke cannot run. The #1064 outage
// happened because a check could silently not run — no skip path here.
if (!adminPin) {
  console.error('[FAIL] SMOKE_ADMIN_PIN is not configured — post-deploy login smoke cannot run');
  process.exit(1);
}

if (expectedCommitSha && !isGitCommitSha(expectedCommitSha)) {
  console.error('[FAIL] SMOKE_EXPECTED_COMMIT_SHA must be a full 40-character lowercase Git commit SHA.');
  process.exit(1);
}

let responseStatus = 0;
let body: HealthBody | null = null;
let healthPassed = false;

for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { Accept: 'application/json' }
    });
    responseStatus = response.status;
    body = await response.json().catch(() => null) as HealthBody | null;
    healthPassed = isSuccessfulHttpStatus(responseStatus) && isHealthyHealthBody(body);

    const versionMatches = healthPassed && matchesExpectedVersion(body?.version, expectedVersion);
    const commitCheck = expectedCommitSha
      ? compareCommitSha(expectedCommitSha, body?.commitSha)
      : null;
    if (versionMatches && (!commitCheck || commitCheck.matches)) break;

    if (attempt < maxAttempts) {
      const reason = healthPassed && commitCheck && !commitCheck.matches
        ? `waiting for selected commit ${expectedCommitSha}; currently serving ${String(body?.commitSha ?? 'no valid commit SHA')}`
        : healthPassed && expectedVersion && body?.version !== expectedVersion
          ? `waiting for release ${expectedVersion}; currently serving ${body?.version}`
          : `waiting for a healthy backend response (HTTP ${responseStatus})`;
      console.warn(`[WAIT] ${reason} (attempt ${attempt}/${maxAttempts})`);
      await sleep(retryDelayMs);
    }
  } catch (error) {
    if (attempt === maxAttempts) {
      console.error('[FAIL] Live health request failed:', error);
      process.exit(1);
    }
    console.warn(`[WAIT] Live health request failed; retrying (attempt ${attempt}/${maxAttempts})`);
    await sleep(retryDelayMs);
  }
}

if (!healthPassed || !isHealthyHealthBody(body)) {
  console.error('[FAIL] Live health check failed:', { status: responseStatus, body });
  process.exit(1);
}

if (!matchesExpectedVersion(body.version, expectedVersion)) {
  console.error('[FAIL] Live backend version does not match the release version:', {
    expectedVersion,
    actualVersion: body.version,
  });
  process.exit(1);
}

if (expectedCommitSha) {
  const commitCheck = compareCommitSha(expectedCommitSha, body.commitSha);
  if (!commitCheck.matches) {
    console.error('[FAIL] Live backend commit does not match the selected release commit SHA:', commitCheck);
    process.exit(1);
  }
}

const frontendResponse = await fetch(frontendUrl, { headers: { Accept: 'text/html' } });
if (!isSuccessfulHttpStatus(frontendResponse.status)) {
  console.error('[FAIL] Live frontend check failed:', { frontendUrl, status: frontendResponse.status });
  process.exit(1);
}

console.log(`[PASS] Live backend ${baseUrl} and frontend ${frontendUrl} are healthy (version ${body.version}, commit SHA ${String(body.commitSha ?? 'unreported')}).`);

// ── Post-deploy login smoke (PR G) ────────────────────────────────────
// The health/version/commit checks above prove the Worker is up and serving
// the right build. They do NOT prove login works. This step runs a REAL PIN
// login against the live Worker and fails the gate if it doesn't — the
// tripwire that would have caught the fast-PIN outage (PR #1064).
const loginResult = await runLoginSmoke({
  baseUrl,
  adminPin,
  retryDelayMs,
  maxNetworkRetries: 3
});

for (const warning of loginResult.warnings) {
  console.warn(`[WARN] ${warning}`);
}

if (!loginResult.ok) {
  console.error(`[FAIL] ${loginResult.failReason ?? 'post-deploy login smoke failed'}`);
  process.exit(1);
}

console.log('[PASS] Post-deploy login smoke: real PIN login succeeded against the live Worker.');
