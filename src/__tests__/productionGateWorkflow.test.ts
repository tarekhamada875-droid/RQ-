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
