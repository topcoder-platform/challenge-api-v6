import { expect } from 'chai';
import { PrismaClient } from '@prisma/client';
import {
  createPostgresAdapter,
  getPostgresSchema,
} from '../../src/common/prisma-adapter';

describe('Prisma PostgreSQL adapter helper', () => {
  it('preserves the schema query parameter for the driver adapter', () => {
    const connectionString =
      'postgresql://user:password@localhost:5432/topcoder?schema=challenges';

    expect(getPostgresSchema(connectionString)).to.equal('challenges');
    expect(
      createPostgresAdapter(connectionString, 'DATABASE_URL'),
    ).to.have.property('provider', 'postgres');
  });

  const databaseTest = process.env.TEST_DATABASE_URL ? it : it.skip;
  databaseTest('resolves raw SQL in a transaction on the selected client', async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('schema', 'information_schema');
    const client = new PrismaClient({ adapter: createPostgresAdapter(url.href, 'REVIEW_DB_URL') });
    try {
      const rows = await client.$transaction(tx => tx.$queryRaw`SELECT current_schema()::text AS schema FROM "tables" LIMIT 1`);
      expect(rows).to.deep.equal([{ schema: 'information_schema' }]);
    } finally {
      await client.$disconnect();
    }
  });

  it('returns no schema when the URL does not select one', () => {
    expect(
      getPostgresSchema('postgresql://user:password@localhost:5432/topcoder'),
    ).to.equal(undefined);
  });

  it('leaves malformed URLs for the PostgreSQL driver to validate', () => {
    expect(getPostgresSchema('not a PostgreSQL URL')).to.equal(undefined);
  });

  it('reports the existing environment variable when a URL is missing', () => {
    expect(() => createPostgresAdapter(undefined, 'REVIEW_DB_URL')).to.throw(
      'REVIEW_DB_URL is not configured',
    );
  });
});
