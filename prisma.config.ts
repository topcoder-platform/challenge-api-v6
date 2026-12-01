import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// The native Prisma migration engine uses different TLS parameters than pg.
function prismaCliUrl(value: string | undefined) {
  if (!value || !URL.canParse(value)) return value;
  const url = new URL(value);
  const ca = url.searchParams.get('sslrootcert');
  if (url.searchParams.get('sslmode') !== 'verify-full' || !ca) return value;

  url.searchParams.set('sslmode', 'require');
  url.searchParams.set('sslaccept', 'strict');
  url.searchParams.set('sslcert', ca);
  url.searchParams.delete('sslrootcert');
  return url.toString();
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Prisma generation does not need a live datasource, while migrate commands
    // continue to use the service's existing DATABASE_URL environment variable.
    url: prismaCliUrl(process.env.DATABASE_URL) ?? '',
  },
});
