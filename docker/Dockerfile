# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=26.15.0
ARG ALPINE_VERSION=3.24
ARG PNPM_VERSION=11.15.1

FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS node-base

FROM node-base AS build-base

ARG PNPM_VERSION

RUN apk upgrade --no-cache \
    && apk add --no-cache 'zlib>=1.4-r0' openssl
WORKDIR /challenge-api
RUN npm install --global pnpm@${PNPM_VERSION}

FROM build-base AS build

COPY . .
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    pnpm install --frozen-lockfile
RUN pnpm run test:dependency-compat
RUN pnpm lint && pnpm build \
    && rm -rf dist/src/scripts dist/src/phase-management/mocks \
    && rm -f dist/tsconfig.build.tsbuildinfo
RUN CI=true pnpm prune --prod \
    && find node_modules -type f \
        \( -name yarn.lock -o -name package-lock.json -o -name pnpm-lock.yaml \
        -o -name npm-shrinkwrap.json \) -delete \
    && rm -f pnpm-lock.yaml \
        node_modules/.modules.yaml \
        node_modules/.package-map.json \
        node_modules/.pnpm-workspace-state-v1.json \
        node_modules/.pnpm/lock.yaml

FROM alpine:${ALPINE_VERSION} AS runtime

# Use the exact Node binary used by the build. Alpine repositories replace old
# nodejs-current packages, so an APK version pin cannot preserve this version.
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
ARG NODE_VERSION
RUN apk upgrade --no-cache \
    && apk add --no-cache 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1' 'zlib>=1.4-r0' ca-certificates libatomic libstdc++ openssl \
    && test "$(node --version)" = "v${NODE_VERSION}" \
    && addgroup -S app \
    && adduser -S -D -u 10001 -G app app

WORKDIR /challenge-api

ENV NODE_OPTIONS="--report-on-fatalerror --report-uncaught-exception --report-signal=SIGUSR2 --report-directory=/challenge-api/reports --report-filename=report.%p.%t.json --enable-source-maps" \
    PRISMA_LOG_LEVEL=info \
    RUST_BACKTRACE=1

# Copy only the compiled application, production dependencies, runtime
# configuration, and Prisma migration assets. Development dependencies, source,
# repository metadata, and lockfiles never enter the production image.
COPY --from=build --chown=app:app /challenge-api/node_modules ./node_modules
COPY --from=build --chown=app:app /challenge-api/dist ./dist
COPY --from=build --chown=app:app /challenge-api/config ./config
COPY --from=build --chown=app:app /challenge-api/docs/swagger.yaml ./docs/swagger.yaml
COPY --from=build --chown=app:app /challenge-api/prisma ./prisma
COPY --from=build --chown=app:app /challenge-api/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=app:app --chmod=0555 /challenge-api/docker/entrypoint.sh /entrypoint.sh
RUN mkdir -p /challenge-api/reports \
    && chown app:app /challenge-api/reports

# Public RDS roots for verified PostgreSQL connections.
ADD --checksum=sha256:b1711d12bae51838581281e23b6cb97b1074016873b4dafc80ed14002462dd77 --chmod=0444 \
    https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem /etc/ssl/certs/rds-us-east-1.pem

USER app

# Mirror the ECS container probe in deploy/{dev,prod}-healthcheck.json so local
# and plain Docker runs report the same health state as the deployed task.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=120s \
    CMD ["node", "-e", "const r=require('node:http').get('http://127.0.0.1:3000/v6/challenges/health',r=>{r.resume();process.exit(r.statusCode>=200&&r.statusCode<300?0:1)});r.setTimeout(4000,()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1))"]

ENTRYPOINT ["/entrypoint.sh"]
