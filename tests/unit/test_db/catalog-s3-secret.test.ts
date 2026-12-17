/**
 * Unit tests for the per-catalog S3 secrets (src/db/pool.ts).
 */

import { buildCatalogS3SecretSql } from '../../../src/db/pool.js';
import type { CatalogEntry } from '../../../src/db/pool.js';

const catalog: CatalogEntry = {
  alias: 'trade',
  type: 'postgres',
  readOnly: true,
  dataPath: 's3://bucket/trade/',
  s3: { accessKey: 'key', secretKey: "se'cret" },
};

describe('buildCatalogS3SecretSql', () => {
  test('scopes the secret to the data path and escapes the credentials', () => {
    const sql = buildCatalogS3SecretSql(catalog);

    expect(sql).toContain('CREATE OR REPLACE SECRET _api_s3_trade (TYPE S3');
    expect(sql).toContain("KEY_ID 'key'");
    expect(sql).toContain("SECRET 'se''cret'");
    expect(sql).toContain("SCOPE ('s3://bucket/trade/')");
  });

  test('also covers a catalog file stored on S3', () => {
    const sql = buildCatalogS3SecretSql({
      ...catalog,
      type: 'file',
      path: 's3://bucket/trade.ducklake',
    });

    expect(sql).toContain("SCOPE ('s3://bucket/trade/', 's3://bucket/trade.ducklake')");
  });

  test('rejects a catalog without any S3 path', () => {
    expect(() => buildCatalogS3SecretSql({ ...catalog, dataPath: '/data/trade/' })).toThrow(
      "Catalog 'trade' has S3 credentials but no s3:// path",
    );
  });
});
