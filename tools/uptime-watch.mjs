#!/usr/bin/env node
/**
 * Uptime Watch probe — the production health contract executed on a schedule
 * by .github/workflows/uptime-watch.yml (every 15 minutes + manual dispatch).
 *
 * Why: deploy-time verification (tools/release-smoke.ts) proves a deploy was
 * correct AT deploy time; nothing watched production between deploys, so a
 * silent failure surfaced only through user reports. This probe is READ-ONLY
 * — two GETs, no credentials, no writes — so it is safe to run forever and
 * can never corrupt production state.
 *
 * This file is ONLY the wiring: argv/env parsing, the real fetch, log lines,
 * GitHub Actions step outputs, and exit codes. Every decision lives in
 * tools/uptime-watch-core.mjs, which is regression-tested without any child
 * processes or network access (server/__tests__/uptimeWatch.test.ts drives
 * it with an injected fetch).
 *
 * Healthy = BOTH targets pass within the retry budget (transient blips must
 * not page anyone). Exit codes: 0 healthy, 1 unhealthy.
 *
 * Usage:
 *   node tools/uptime-watch.mjs \
 *     [--worker-url URL] [--frontend-url URL] \
 *     [--attempts N] [--retry-delay-ms N] [--timeout-ms N]
 * Environment fallbacks: WORKER_URL, FRONTEND_URL, ATTEMPTS, RETRY_DELAY_MS,
 * TIMEOUT_MS.
 */

import {
  buildSummary,
  describeFrontendResponse,
  describeWorkerResponse,
  parseArgs,
  probeTarget,
  writeGithubOutput,
} from './uptime-watch-core.mjs';

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = parseArgs(process.argv.slice(2));
  log(`[uptime-watch] probing worker ${config.workerUrl}/api/health and frontend ${config.frontendUrl}`);

  const worker = await probeTarget(
    'worker',
    `${config.workerUrl}/api/health`,
    describeWorkerResponse,
    true,
    config,
    fetch,
    log,
  );
  const frontend = await probeTarget(
    'frontend',
    config.frontendUrl,
    describeFrontendResponse,
    false,
    config,
    fetch,
    log,
  );

  const { healthy, summary } = buildSummary(worker, frontend);
  log(`[uptime-watch] ${summary}`);

  const githubOutput = process.env.GITHUB_OUTPUT;
  if (githubOutput) writeGithubOutput(githubOutput, healthy, summary);

  process.exit(healthy ? 0 : 1);
}

main().catch((error) => {
  console.error('[uptime-watch] unexpected probe crash:', error);
  process.exit(1);
});
