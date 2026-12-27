# Topcoder Challenge API

This microservice provides access and interaction with all sorts of Challenge data.

## Development status

### Deployment status

Dev: [![CircleCI](https://circleci.com/gh/topcoder-platform/challenge-api-v6/tree/develop.svg?style=svg)](https://circleci.com/gh/topcoder-platform/challenge-api-v6/tree/develop) Prod: [![CircleCI](https://circleci.com/gh/topcoder-platform/challenge-api-v6/tree/master.svg?style=svg)](https://circleci.com/gh/topcoder-platform/challenge-api-v6/tree/master)

## Swagger definition

- [Swagger](https://api.topcoder.com/v6/challenges/api-docs/)

## Intended use

- Production API

## Related repos

- [Resources API](https://github.com/topcoder-platform/resources-api)

## Prerequisites

- [Node.js](https://nodejs.org/en/) 26.5.1 (use the version in `.nvmrc`)
- [pnpm](https://pnpm.io/) 11.15.1
- [AWS S3](https://aws.amazon.com/s3/)
- [Docker](https://www.docker.com/)
- [Docker Compose](https://docs.docker.com/compose/)

## Container build

Run `./build.sh challenge-api-v6` to build the production image locally. The
production and `mock-api/Dockerfile` images pin Node 26.15.0 and Alpine 3.24 for
both stages. Build the mock with `docker build -f mock-api/Dockerfile -t challenge-api-v6-mock .`.
The runtime copies
the Node binary from the same official Node image used by the build stage,
installs its runtime libraries, and checks the resulting Node version during
the image build. This avoids depending on an old `nodejs-current` APK remaining
available in Alpine's package repository. npm and pnpm remain in the build stage;
the application runs as the existing non-root `app` user.

When changing Node or Alpine, update the Dockerfile arguments together with
`.nvmrc` and verify the full image build. `PNPM_VERSION` is explicitly passed
into the build stage so the configured package-manager version is respected.

## Technology

The API is written in TypeScript and runs on NestJS 11 with the Express adapter.
The adapter mounts the established Express middleware and route graph so existing
HTTP routes, validation, authentication, response bodies, and middleware ordering
remain compatible. Database access uses Prisma 7 with the PostgreSQL driver
adapter. Domain events continue to be sent through the existing Bus API wrapper;
this service does not connect to Kafka directly.

The API runtime client and the checked-in external client use Prisma 7. The
external client has a stable package wrapper at
`packages/challenge-prisma-client`; generated Prisma files live below its
`generated` directory so regeneration cannot overwrite the public contract.

## External Prisma client

Services that need to aggregate challenge data directly can install the
`packages/challenge-prisma-client` Git subdirectory as
`@topcoder/challenge-api-v6`. The package exports all generated challenge
models, enums, Prisma helpers, and `PrismaClient`, plus this supported factory:

```ts
import { createChallengePrismaClient } from '@topcoder/challenge-api-v6';

const challenges = createChallengePrismaClient(process.env.CHALLENGE_DATABASE_URL, {
  log: ['warn', 'error'],
});
```

`createChallengePrismaClient(connectionString, options?)` creates a Prisma 7
PostgreSQL driver adapter, preserves the optional `schema` query parameter in
the connection URL, and returns a disconnected client that connects lazily on
its first query. Call `$disconnect()` during application shutdown. The factory
throws `TypeError` when `connectionString` is empty or not a string; Prisma may
raise its normal configuration and database errors while creating or using the
client. Connection-defining `adapter` and `accelerateUrl` options are owned by
the factory and intentionally excluded from its options type.

## Configuration

Configuration for the application is at `config/default.js`.
The following parameters can be set in config files or in env variables:

- READONLY: sets the API in read-only mode. POST/PUT/PATCH/DELETE operations will return 403 Forbidden
- LOG_LEVEL: the log level, default is 'debug'
- PORT: the server port, default is 3000
- CORS_ALLOWED_ORIGINS: comma-separated exact HTTPS browser origins allowed to
  call the API; HTTP is accepted only for localhost development origins
  (overrides the defaults). When overriding this value, include
  `https://support.topcoder.com` in production and
  `https://support.topcoder-dev.com` in development so the Support app can load
  active challenges when opening a request.
- AUTH_SECRET: The authorization secret used during token verification.
- VALID_ISSUERS: The valid issuer of tokens.
- AUTH0_URL: AUTH0 URL, used to get M2M token
- AUTH0_PROXY_SERVER_URL: AUTH0 proxy server URL, used to get M2M token
- AUTH0_AUDIENCE: AUTH0 audience, used to get M2M token
- TOKEN_CACHE_TIME: AUTH0 token cache time, used to get M2M token
- AUTH0_CLIENT_ID: AUTH0 client id, used to get M2M token
- AUTH0_CLIENT_SECRET: AUTH0 client secret, used to get M2M token
- BUSAPI_URL: Bus API URL
- KAFKA_ERROR_TOPIC: Kafka error topic used by bus API wrapper
- AMAZON.AWS_ACCESS_KEY_ID: The Amazon certificate key to use when connecting.
- AMAZON.AWS_SECRET_ACCESS_KEY: The Amazon certificate access key to use when connecting.
- AMAZON.AWS_REGION: The Amazon certificate region to use when connecting.
- AMAZON.ATTACHMENT_S3_BUCKET: the AWS S3 bucket to store attachments
- FILE_UPLOAD_SIZE_LIMIT: the file upload size limit in bytes
- MEMBERS_API_URL: member-api members base URL; used to trigger challenge submitter rating updates after a challenge is completed
- RESOURCES_API_URL: TC resources API base URL
- GROUPS_API_URL: TC groups API base URL
- PROJECTS_API_URL: TC projects API base URL
- CHALLENGE_MIGRATION_APP_URL: migration app URL
- TERMS_API_URL: TC Terms API Base URL
- COPILOT_RESOURCE_ROLE_IDS: copilot resource role ids allowed to upload attachment
- HEALTH_CHECK_TIMEOUT: health check timeout in milliseconds
- SCOPES: the configurable M2M token scopes, refer `config/default.js` for more details
- M2M_AUDIT_HANDLE: the audit name used when perform create/update operation using M2M token
- FORUM_TITLE_LENGTH_LIMIT: the forum title length limit
- OPPORTUNITIES_CHALLENGE_URL: base URL of a challenge in the opportunities app; the challenge
  discussion URL is built from it as `<OPPORTUNITIES_CHALLENGE_URL>/<challengeId>?tab=forum`
- DATABASE_URL: PostgreSQL connection URL for the challenge database
- REVIEW_DB_URL: optional PostgreSQL connection URL for review data; existing
  deployments may continue to omit it when review-database access is not used
- FORUMS_DB_URL: optional PostgreSQL connection URL used to populate live
  `numOfPosts` challenge response counters. `FORUMS_DATABASE_URL` is
  accepted as a compatibility alias. When neither variable is configured or
  the Forums lookup fails, challenge reads remain available and return zero.

You can find sample `.env` files inside the `/docs` directory.
The TypeScript, NestJS, and Prisma 7 migration does not introduce or rename any
configuration parameters.

## Available commands

Run `nvm use` before pnpm commands. Make sure `DATABASE_URL` is set before any
database operation or application startup.

1. Install dependencies and generate both Prisma clients: `pnpm install`
2. Build the API: `pnpm build`
3. Create or update local database tables: `pnpm create-tables`
4. Seed tables: `pnpm seed-tables`
5. Start local supporting services: `pnpm services:up`
6. Stop local supporting services: `pnpm services:down`
7. Check supporting-service logs: `pnpm services:logs`

### Notes

- The seed data are located in `src/scripts/seed`

## Local Deployment

0. Select the repository's Node 26.15.0 version with

   ```bash
   nvm use
   ```

1. ⚙ Local config
   In the `challenge-api` root directory create `.env` file with the next environment variables. Values for **Auth0 config** should be shared with you on the forum.<br>

   ```bash
   # Auth0 config
   AUTH0_URL=
   AUTH0_PROXY_SERVER_URL=
   AUTH0_AUDIENCE=
   AUTH0_CLIENT_ID=
   AUTH0_CLIENT_SECRET=
   ```

   - Values from this file are automatically used by the application and Prisma commands.
   - ⚠️ Never commit this file or its copy to the repository!

   Please make sure database url is configured before everything.
   ```bash
   DATABASE_URL=
   ```

   Then run `pnpm install`. The postinstall hook generates both the internal and
   external Prisma 7 clients.

2. 🚢 Start docker-compose with services which are required to start Topcoder Challenges API locally

   ```bash
   pnpm services:up
   ```
   This command will start postgres with docker-compose.

   If you are running services with docker, you can run:
   ```bash
   docker run -d --name challengedb -p 5432:5432 \
      -e POSTGRES_USER=johndoe -e POSTGRES_DB=challengedb \
      -e POSTGRES_PASSWORD=mypassword \
      postgres:16.8
   ```

   The command to set `DATABASE_URL` environment variable will be like
   ```bash
   export DATABASE_URL="postgresql://johndoe:mypassword@localhost:5432/challengedb?schema=public"
   ```
   Set it before running database commands or starting the API.


3. ♻ Running mock-api:

   TopCoder Challenge API calls many other APIs like Terms API, Groups API, Projects API, Resources API.

   Starting them all is a little complicated. Mock APIs are created in `mock-api`.

   You can run it with
   ```bash
   cd mock-api
   npm start
   ```
   It will start a mock service at port `4000` at default, and it works well with Challenge API.

   You might also need to update the API URLs in `config/default.js` Line 44~57 with environment variables. The commands are like:
   ```bash
   export RESOURCES_API_URL="http://localhost:4000/v5/resources"
   export PROJECTS_API_URL="http://localhost:4000/v5/projects"
   export TERMS_API_URL="http://localhost:4000/v5/terms"
   export RESOURCE_ROLES_API_URL="http://localhost:4000/v5/resource-roles"
   ```

4. ♻ Create tables and setup testdata

   To create database tables, you can run:
   ```bash
   pnpm create-tables
   ```

   To create test data, you can run:
   ```bash
   pnpm seed-tables
   ```

5. Configure external integrations

   Authenticated operations and event publication use the existing Auth0 and
   Bus API settings. Configure `AUTH0_*` and `BUSAPI_URL` for environments that
   exercise those paths. Topics disabled by the existing topic configuration are
   skipped exactly as before; no local Kafka connection is required.

6. 🚀 Start Topcoder Challenge API

   ```bash
   pnpm start
   ```

   The Topcoder Challenge API will be served on `http://localhost:3000`

## Production deployment

- TBD

## Running tests

### Configuration

Tests use `config/default.js` plus environment-variable overrides. The following
test parameters can be set with environment variables:

- ADMIN_TOKEN: admin token
- COPILOT_TOKEN: copilot token
- USER_TOKEN: user token
- EXPIRED_TOKEN: expired token
- INVALID_TOKEN: invalid token
- M2M_FULL_ACCESS_TOKEN: M2M full access token
- M2M_READ_ACCESS_TOKEN: M2M read access token
- M2M_UPDATE_ACCESS_TOKEN: M2M update (including 'delete') access token
- S3_ENDPOINT: endpoint of AWS S3 API, for unit and e2e test only; default to `localhost:9000`

### Prepare

- Start Local services in docker.
- Create tables.
- Various config parameters should be properly set.

Seeding db data is not needed.

### Running unit tests

To run unit tests alone

```bash
pnpm test
```

To smoke-test the packaged external Prisma factory without connecting to a
database:

```bash
pnpm test:external-client
```

To run unit tests with coverage report

```bash
pnpm test:cov
```

### Running integration tests

To run integration tests alone

```bash
pnpm e2e
```

To run integration tests with coverage report

```bash
pnpm e2e:cov
```

## Verification

Refer to the verification document `Verification.md`

## Notes

- after uploading attachments, the returned attachment ids should be used to update challenge;
  finally, attachments have challengeId field linking to their challenge,
  challenge also have attachments field linking to its attachments,
  this will speed up challenge CRUDS operations.

- Topic names are defined in `app-constants.ts`. Event envelopes are posted to
  the Bus API, which owns Kafka integration for this service.

**Downstream Usage**

- This service is consumed by multiple Topcoder apps. Below is a quick map of where and how it’s called to help with debugging.

**platform-ui**

- Admin and Review apps read challenge data and metadata via v6 endpoints:
  - Search challenges: `GET /v6/challenges?{filters}`. See `platform-ui/src/apps/admin/src/lib/services/challenge-management.service.ts`.
  - Fetch challenge by id: `GET /v6/challenges/{id}`. See `platform-ui/src/apps/admin/src/lib/services/challenge-management.service.ts` and `platform-ui/src/apps/review/src/lib/services/challenges.service.ts`.
  - Challenge types and tracks: `GET /v6/challenge-types`, `GET /v6/challenge-tracks`. See `platform-ui/src/apps/admin/src/lib/services/challenge-management.service.ts` and `platform-ui/src/apps/review/src/lib/services/challenges.service.ts`.
  - Support requests: `POST /v6/challenges/support-requests` (requires a member JWT). See `platform-ui/src/libs/shared/lib/components/contact-support-form/contact-support-functions/contact-support-store/contact-support.store.ts`.
- Local dev proxy maps `/v6/challenges`, `/v6/challenge-types`, `/v6/challenge-tracks`, `/v6/challenge-phases`, and `/v6/timeline-templates` to this service on port 3000. See `platform-ui/src/config/environments/local.env.ts`.

**community-app**

- Uses v6 endpoints for public challenge listing and details:
  - List/search challenges for dashboards and content blocks: `GET /v6/challenges?{filters}`. See `community-app/src/shared/services/dashboard.js` and `community-app/src/shared/actions/contentful.js`.
  - Fetch challenge details (e.g., for review opportunity details pages): `GET /v6/challenges/{id}`. See `community-app/src/shared/services/reviewOpportunities.js`.

**work-manager**

- Work Manager CRUD and metadata flows rely on v6 Challenge API:
  - Get challenge details: `GET /v6/challenges/{id}`. See `work-manager/src/services/challenges.js`.
  - Create/update/delete challenges: `POST /v6/challenges`, `PUT /v6/challenges/{id}`, `PATCH /v6/challenges/{id}`, `DELETE /v6/challenges/{id}`. See `work-manager/src/services/challenges.js`.
  - Manage attachments: `POST /v6/challenges/{id}/attachments`, `DELETE /v6/challenges/{id}/attachments/{attachmentId}`. See `work-manager/src/services/challenges.js`.
  - Default reviewers: `GET /v6/challenge/default-reviewers?typeId&trackId`. See `work-manager/src/services/challenges.js`.
  - Challenge metadata: `GET /v6/challenge-types`, `GET /v6/challenge-tracks`, `GET /v6/challenge-phases`, `GET /v6/challenge-timelines`. See `work-manager/src/services/challenges.js` and config under `work-manager/config/constants/*`.
- Challenge `metadata` may include `submission_type` to override the community-app submission flow:
  `zip` shows the standard Topcoder zip upload page, and `url` shows the Topgear URL upload page.
  When omitted, consumers should keep their existing default behavior.
- Challenge `metadata` uses the exact string values `true` and `false` for `is_test_challenge`.
  Challenge creation adds `is_test_challenge: false` when it is omitted. `NEW` challenges retain
  their existing deletion behavior. A `COMPLETED` or `CANCELLED*` challenge can be deleted when this
  metadata value is exactly `true`; `DRAFT`, `APPROVED`, and `ACTIVE` challenges cannot use this
  bypass. Any update that starts in or transitions to a completed or cancelled status cannot change
  the effective `is_test_challenge` value; omitting metadata preserves it. Normal authorization
  checks still apply.
- Role-specific member competition searches use
  `GET /v6/challenges?memberId={memberId}&resourceRoleId={resourceRoleUuid}`.
  `resourceRoleId` is an exact UUID and requires `memberId`. The resource role is
  applied before all challenge filters, global sorting, totals, and pagination;
  omitting it preserves the existing any-resource behavior of `memberId`. This
  public query only narrows results and never grants access: anonymous callers
  retain anonymous visibility, and authenticated callers remain subject to
  whitelist, group, and task rules based on the caller. For “My competitions,”
  pass only `memberId` when every challenge resource association (including
  Submitter, Copilot, and Manager) should remain visible; add the configured
  Submitter resource-role UUID only for registration-specific searches. Public
  active listings can use `hasCurrentPhase=true` to exclude scheduled ACTIVE
  challenges without excluding challenges that have moved into Review. Deploy
  migration `20260813130000_add_role_to_member_access_view` before this service
  version, because the generated Prisma client expects the view's new `roleId`
  column.
- Past competition lists can use `status=COMPLETED&sortBy=endDate&sortOrder=desc`
  to show the most recently completed challenges first. End-date sorting places
  missing dates last in either direction, retaining those challenges in the
  results and totals. Equal dates (including missing dates) are ordered by
  ascending challenge id before pagination, consistently for public and
  member-filtered searches.
- API base configuration points to v6 in dev/local and v5 in prod (for compatibility):
  - Dev: `work-manager/config/constants/development.js`.
  - Local: `work-manager/config/constants/local.js`.
  - Prod: `work-manager/config/constants/production.js`.

## Shared authentication and bus client (v6 refresh)

This branch uses `tc-core-library-js` **4.0.0-rc.1**. Use its named
`createJwtVerifier` / `createJwtAuthenticator`, `createM2MClient`, and
`createBusApiClient` exports for shared authentication and bus API publishing.
Service-specific roles, scopes, sessions and ownership checks remain in this service.
The former bus wrapper dependency and local JWT cryptography must not be reintroduced.

RSA verification requires an exact configured issuer and audience (`JWT_AUDIENCE`
for client tokens, `AUTH0_AUDIENCE` for machine/API tokens, or this service's explicit
issuer-policy settings). HMAC secrets must be at least 32 bytes; no default secret
is supplied. Expiry is enforced. Machine identity comes from the shared verifier,
not the presence of scopes. Supply real development credentials through the service's
existing environment configuration before deployment.

Bus publishers use `createBusApiClient(config).postEvent(event)` with the existing
event envelope and optional key. Configure `BUSAPI_URL` for v6 and the existing
OAuth credentials/token provider. The client uses bounded HTTPS requests and does
not retry POSTs automatically. Application retry/outbox behavior remains local.

See the [core migration guide](https://github.com/topcoder-platform/tc-core-library-js/blob/v4.0.0-rc.1/MIGRATION.md)
for the API mapping, compatibility requirements, and rollout scope.

The `@topcoder/forums-api-v6` database client dependency is pinned to its matching refresh commit so it cannot pull the legacy core or bus wrapper back into this dependency graph.

## Shared JWT deployment configuration

Development deployments load `/config/common/global-appvar` alongside the service's
application parameters. JWT verification uses the same four settings as the other
v6 services: `VALID_ISSUERS` (JSON array or comma-separated exact issuers),
`AUTH_SECRET` (the existing shared HS256 signing key, at least 32 UTF-8 bytes),
`JWT_AUDIENCE` (the browser application's audience), and `AUTH0_AUDIENCE` (the
machine/API audience). RSA keys are fetched over HTTPS from the trusted issuer's
`/.well-known/jwks.json`. Audience settings must reach the shared verifier; OAuth
client IDs/secrets used for outbound requests are independent of JWT audiences.

The development browser audience is `BXWXUWnilVUPdN01t2Se29Tw2ZYNGZvH`, and the
machine audience is `https://m2m.topcoder-dev.com/`. Use the existing Parameter Store
secret rather than creating a per-service key. Reconcile any service-specific
overrides of these four keys with the global values before deployment. Parameters
are consumed on deployment/task startup; changing Parameter Store alone does not
replace running tasks. Existing role, scope, ownership and active-session checks
continue after JWT verification.

Protected and optional-authentication routes share one authenticator instance,
including its bounded JWKS cache.

## Production technical and security runbook

[Service overview and runbook contents](docs/runbook-01-service-overview.md)
