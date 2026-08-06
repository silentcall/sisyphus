FROM node:24-bookworm-slim AS base

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates gosu tini \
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

WORKDIR /var/lib/sisyphus
RUN install -d -o sisyphus -g sisyphus -m 0700 /var/lib/sisyphus /var/backups/sisyphus \
    && install -d -o root -g root -m 0755 /opt/sisyphus/defaults

COPY --from=builder /opt/sisyphus/node_modules /opt/sisyphus/node_modules
COPY --from=builder /opt/sisyphus/dist /opt/sisyphus/dist
COPY package.json package-lock.json /opt/sisyphus/
COPY web /opt/sisyphus/web
COPY gridbot.config.example.json /opt/sisyphus/defaults/gridbot.config.json
COPY --chmod=0755 scripts/docker-entrypoint.sh /usr/local/bin/sisyphus-entrypoint

# Drop privilege in the image, not in the entrypoint. compose.yaml sets
# cap_drop: ALL, which removes CAP_CHOWN and CAP_DAC_OVERRIDE — so a root
# process could neither chown the state volume nor even traverse it, since the
# directory below is mode 0700 owned by sisyphus. Docker propagates that
# ownership into a fresh named volume, so the bootstrap does not need root at
# all; taking it would only produce a crash loop.
USER sisyphus

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sisyphus-entrypoint"]
CMD ["node", "/opt/sisyphus/dist/index.js"]
