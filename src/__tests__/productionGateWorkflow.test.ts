import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const releaseWorkflow = readFileSync(
  resolve(process.cwd(), '.github/workflows/production-gate.yml'),
  'utf8'
);

describe('production gate pull request triggers', () => {
  it('runs again when a draft pull request is marked ready for review', () => {
    expect(releaseWorkflow).toContain(
      'types: [opened, synchronize, reopened, ready_for_review]'
    );
  });
});

describe('production gate Pages deployment', () => {
  it('uses the configured production branch instead of preview deployments', () => {
    const commands = releaseWorkflow.match(/wrangler pages deploy dist[^\n]*/g) ?? [];
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toContain('--branch="$production_branch"');
    }
    expect(releaseWorkflow).not.toContain('production_branch // "main"');
  });
});
