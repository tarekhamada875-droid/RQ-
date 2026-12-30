import { describe, expect, it } from 'vitest';
import { GARAGE_DOC_SPEC, rowToDoc, type TableDocSpec } from './docShape';

describe('rowToDoc JSON spread boundaries', () => {
  it('keeps canonical garage fields authoritative over extraJson', () => {
    const doc = rowToDoc({
      id: 'g1',
      name: 'Stored garage',
      isDeleting: 1,
      extraJson: JSON.stringify({
        id: 'evil',
        name: 'JSON garage',
        isDeleting: false,
        customField: 'kept',
      }),
    }, GARAGE_DOC_SPEC);

    expect(doc).toMatchObject({
      id: 'g1',
      name: 'Stored garage',
      isDeleting: true,
      customField: 'kept',
    });
  });

  it('protects renamed and nested fields while preserving extra fields', () => {
    const spec: TableDocSpec = {
      jsonSpread: ['extraJson'],
      jsonNested: { reportJson: 'report' },
      renames: { legacyValue: 'canonicalValue' },
    };
    const doc = rowToDoc({
      id: 'row-1',
      legacyValue: 7,
      reportJson: JSON.stringify({ source: 'column' }),
      extraJson: JSON.stringify({
        id: 'evil',
        canonicalValue: 99,
        report: { source: 'json' },
        extra: 'kept',
      }),
    }, spec);

    expect(doc).toMatchObject({
      id: 'row-1',
      canonicalValue: 7,
      report: { source: 'column' },
      extra: 'kept',
    });
  });
});
