# #647: both stages are pinned by digest, so a moving `node:22-alpine` tag cannot
# swap the toolchain under a build whose diff says nothing about it. Update both
# lines together from the digest a fresh pull resolved;
# test/dockerfilePins.test.ts rejects any FROM without @sha256:<64 lowercase hex>.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# #395: src/lib/deployments.ts imports the shared pure drift/gate module under
# scripts/lib, so the build stage needs that tree as well as src.
COPY scripts ./scripts
RUN npm run build

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime
# CVE-2026-124709: the scanned image is this final stage, and the digest above
# (alpine 3.24) ships openssl/libcrypto3/libssl3 3.5.9-r0 while the fixed
# 3.5.9-r2 is in the same repository. Only the two libraries trivy reports are
# named; the `openssl` CLI package is not installed in this image, so naming it
# would add nothing. The refresh cannot pull the rest of the image with it, and
# the build stage is never scanned. The digest pin is unchanged (#647).
RUN apk upgrade --no-cache libcrypto3 libssl3
# #183: the build identity. The build stage has no `.git`, so the commit can
# only reach the image through these two build args; `/healthz` serves them so a
# deploy can be named from outside. An unstamped local build answers `unknown`
# rather than inventing a value.
ARG GIT_SHA=
ARG BUILD_TIME=
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    HOST=0.0.0.0 \
    GIT_SHA=${GIT_SHA} \
    BUILD_TIME=${BUILD_TIME}
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY scripts ./scripts
# #1421 review: the boot guard resolves MIGRATIONS_DIR to db/postgres, so the
# runtime image carries the schema it is supposed to name in a refusal.
COPY db ./db
COPY bridge ./bridge
# The console reads these two to state which release it runs; without them the
# admin release card would say "not available in this build".
COPY CHANGELOG.md ./
COPY changelog.d ./changelog.d
RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "dist/index.js"]
