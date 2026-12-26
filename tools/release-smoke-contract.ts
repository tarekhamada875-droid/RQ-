export type CommitShaCheck =
  | {
      matches: true;
      expectedCommitSha: string;
      actualCommitSha: string;
    }
  | {
      matches: false;
      expectedCommitSha: string;
      actualCommitSha: unknown;
      reason: 'invalid-expected-sha' | 'missing-or-invalid-actual-sha' | 'commit-sha-mismatch';
    };

export const isGitCommitSha = (value: unknown): value is string => (
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
);

export function compareCommitSha(expectedCommitSha: string, actualCommitSha: unknown): CommitShaCheck {
  if (!isGitCommitSha(expectedCommitSha)) {
    return {
      matches: false,
      expectedCommitSha,
      actualCommitSha,
      reason: 'invalid-expected-sha'
    };
  }

  if (!isGitCommitSha(actualCommitSha)) {
    return {
      matches: false,
      expectedCommitSha,
      actualCommitSha,
      reason: 'missing-or-invalid-actual-sha'
    };
  }

  if (actualCommitSha !== expectedCommitSha) {
    return {
      matches: false,
      expectedCommitSha,
      actualCommitSha,
      reason: 'commit-sha-mismatch'
    };
  }

  return { matches: true, expectedCommitSha, actualCommitSha };
}

export type HealthBody = {
  status?: unknown;
  adminSdk?: unknown;
  version?: unknown;
  commitSha?: unknown;
};

export type HealthyHealthBody = HealthBody & {
  status: 'ok';
  adminSdk?: true;
  version: string;
};

export const isSuccessfulHttpStatus = (status: number): boolean => (
  Number.isInteger(status) && status >= 200 && status < 300
);

export const isHealthyHealthBody = (body: unknown): body is HealthyHealthBody => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;

  const health = body as HealthBody;
  // Firebase erasure step 2 (2026-12): the D1-era Worker no longer reports
  // adminSdk at all (server/workerFoundationRoutes.ts), so absence is healthy.
  // Only an explicit false (an explicitly unhealthy admin check) is rejected.
  return (
    health.status === 'ok' &&
    health.adminSdk !== false &&
    typeof health.version === 'string' &&
    health.version.trim().length > 0 &&
    health.version.toLowerCase() !== 'unknown'
  );
};

export const matchesExpectedVersion = (actualVersion: unknown, expectedVersion: string): boolean => (
  !expectedVersion || actualVersion === expectedVersion
);

// ── PWA installability contract (owner rule 2026-12-26) ────────────────
// "Install must always produce a real app, never a shortcut — under any
// circumstances." The shortcut trap hit twice: before #1164 the manifest
// shipped SVG-only icons (WebAPK minting rejects them), and until
// 2026-12-17 the SW precache served manifest.json cache-first, so devices
// running an old worker kept feeding Chrome a stale manifest that froze
// the installability check (see vite.config.ts). These helpers describe
// every violation instead of a boolean so a failing deploy log tells the
// truth in one read.

const isNonEmptyString = (value: unknown): value is string => (
  typeof value === 'string' && value.trim().length > 0
);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/**
 * Reads the pixel dimensions out of a PNG IHDR header. Returns null for
 * anything that is not a real PNG — including the SPA-fallback HTML that
 * Cloudflare Pages serves for deleted icon paths (the exact failure that
 * made Chrome fall back to shortcuts before #1164).
 */
export const pngDimensions = (bytes: Uint8Array): { width: number; height: number } | null => {
  if (bytes.length < 24) return null;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  // IHDR must be the first chunk: 13-byte payload, "IHDR" at bytes 12..15,
  // big-endian width at 16 and height at 20.
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!width || !height) return null;
  return { width, height };
};

export const declaredSizesMatch = (
  sizes: string,
  dimensions: { width: number; height: number }
): boolean => (
  sizes.split(/\s+/).some((token) => token === `${dimensions.width}x${dimensions.height}`)
);

export const describeManifestInstallProblems = (manifest: unknown): string[] => {
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    return ['manifest is not a JSON object'];
  }

  const m = manifest as Record<string, unknown>;
  const problems: string[] = [];

  if (!isNonEmptyString(m.name)) problems.push('name is missing or empty');
  if (!isNonEmptyString(m.short_name)) problems.push('short_name is missing or empty');
  if (m.start_url !== '/') problems.push('start_url must be "/"');
  if (m.scope !== '/') problems.push('scope must be "/"');
  if (m.id !== '/rq') problems.push('id must be "/rq" so the installed-app identity stays stable');
  if (m.display !== 'standalone') {
    problems.push('display must be "standalone" (any other value makes Chrome fall back to a shortcut)');
  }
  if (m.dir !== 'rtl' || m.lang !== 'ar') problems.push('dir/lang must be rtl/ar (Arabic-only product)');
  if (m.prefer_related_applications !== false) {
    problems.push('prefer_related_applications must be false');
  }
  if (m.share_target !== undefined) {
    problems.push('share_target must stay absent (removed at owner request in #1243)');
  }

  if (!Array.isArray(m.icons) || m.icons.length === 0) {
    problems.push('icons must be a non-empty array');
    return problems;
  }

  const anyPurposeSizes = new Set<string>();
  let hasMaskable = false;
  m.icons.forEach((icon, index) => {
    const label = `icons[${index}]`;
    const entry = (icon ?? {}) as Record<string, unknown>;
    if (!isNonEmptyString(entry.src) || !entry.src.startsWith('/')) {
      problems.push(`${label}.src must be a same-origin absolute path`);
    }
    // SVG manifest icons froze WebAPK minting before #1164 — the minter
    // downloads and rasterizes icons server-side. PNG only, permanently.
    if (entry.type !== 'image/png') {
      problems.push(`${label}.type must be "image/png" (SVG icons broke WebAPK minting before #1164)`);
    }
    if (!isNonEmptyString(entry.sizes) || !/^\d+x\d+( \d+x\d+)*$/.test(entry.sizes)) {
      problems.push(`${label}.sizes must be a "WxH" list`);
    }
    if (typeof entry.purpose !== 'string' || entry.purpose.length === 0) {
      problems.push(`${label}.purpose is required`);
    }
    if (
      isNonEmptyString(entry.sizes) &&
      typeof entry.purpose === 'string' &&
      entry.purpose.split(/\s+/).includes('any')
    ) {
      entry.sizes.split(/\s+/).forEach((size) => anyPurposeSizes.add(size));
    }
    if (typeof entry.purpose === 'string' && entry.purpose.split(/\s+/).includes('maskable')) {
      hasMaskable = true;
    }
  });

  if (!anyPurposeSizes.has('192x192')) {
    problems.push('a purpose-any 192x192 PNG icon is required (Chrome install minimum)');
  }
  if (!anyPurposeSizes.has('512x512')) {
    problems.push('a purpose-any 512x512 PNG icon is required (WebAPK minting / splash)');
  }
  if (!hasMaskable) {
    problems.push('a maskable icon is required (Android adaptive launcher)');
  }

  return problems;
};
