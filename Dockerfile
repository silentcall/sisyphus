# Debian 13 (trixie) rather than 12 (bookworm): bookworm-slim ships perl, whose
# 5.36 packaging carried the last 2 critical and 2 high CVEs in this image.
# trixie-slim does not install perl at all. Both stages share this base, so the
# glibc better-sqlite3 compiles against always matches the one it runs against.
FROM node:24-trixie-slim AS base

# No gosu. It exists to drop privilege from a root entrypoint, and this image
# has not run as root since USER sisyphus was added — so it was dead weight
# carrying a Go stdlib from 2024 with 4 critical and 29 high CVEs, which was
# every golang finding in the image. tini stays: it is C, and it is what makes
# Node PID 1 handle signals and reap children.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 sisyphus \
    && useradd --system --uid 10001 --gid sisyphus --home-dir /var/lib/sisyphus --shell /usr/sbin/nologin sisyphus

FROM base AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends g++ make python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/sisyphus
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM base AS runtime

# Stamp the source revision into the image. recenter.sh compares this against
# `git rev-parse HEAD` before it flattens or rewrites bounds, because every
# line it runs is the IMAGE's code, not the working tree's. Defaults to
# "unknown" so an un-stamped build still runs; recenter.sh then warns for the
# canary and REFUSES for live. Build through scripts/build.sh, which always
# passes the stamp.
ARG SISYPHUS_BUILD_SHA=unknown
ENV SISYPHUS_BUILD_SHA=$SISYPHUS_BUILD_SHA

WORKDIR /var/lib/sisyphus
RUN install -d -o sisyphus -g sisyphus -m 0700 /var/lib/sisyphus /var/backups/sisyphus \
    && install -d -o root -g root -m 0755 /opt/sisyphus/defaults

COPY --from=builder /opt/sisyphus/node_modules /opt/sisyphus/node_modules
COPY --from=builder /opt/sisyphus/dist /opt/sisyphus/dist
COPY package.json package-lock.json /opt/sisyphus/
COPY web /opt/sisyphus/web
COPY gridbot.config.example.json /opt/sisyphus/defaults/gridbot.config.json
COPY lab.trial.json /opt/sisyphus/defaults/lab.trial.json
COPY --chmod=0755 scripts/docker-entrypoint.sh /usr/local/bin/sisyphus-entrypoint

# The runtime runs the engine under an OS `flock` and nothing else — npm, npx, corepack
# and yarn are build-time tools that only ship here because the base image
# carries them. They bring their own bundled dependency tree (tar,
# brace-expansion, ip-address, undici), which is the entire remaining npm-side
# CVE surface. Removing them changes nothing the container can do.
RUN rm -rf /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

# Drop privilege in the image, not in the entrypoint. compose.yaml sets
# cap_drop: ALL, which removes CAP_CHOWN and CAP_DAC_OVERRIDE — so a root
# process could neither chown the state volume nor even traverse it, since the
# directory below is mode 0700 owned by sisyphus. Docker propagates that
# ownership into a fresh named volume, so the bootstrap does not need root at
# all; taking it would only produce a crash loop.
USER sisyphus

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sisyphus-entrypoint"]
CMD ["node", "/opt/sisyphus/dist/index.js"]
