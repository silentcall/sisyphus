import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function serviceBlock(compose: string, name: "live" | "canary" | "paper"): string {
  const marker = `  ${name}:\n`;
  const start = compose.indexOf(marker);
  assert.notEqual(start, -1, `${name} service exists`);
  const boundary = /^(?: {2}[a-z][a-z0-9_-]*:|[a-z][a-z0-9_-]*:)\s*$/gm;
  boundary.lastIndex = start + marker.length;
  const next = boundary.exec(compose);
  return compose.slice(start, next?.index ?? compose.length);
}

function graceSeconds(value: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(value);
  assert.ok(match, `supported stop_grace_period: ${value}`);
  const amount = Number(match[1]);
  return amount * (match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1);
}

test("compose preserves the halt ladder and clean-stop restart semantics", () => {
  const compose = read("compose.yaml");
  for (const name of ["live", "canary"] as const) {
    const block = serviceBlock(compose, name);
    const grace = /^ {4}stop_grace_period:\s*([^\s#]+).*$/m.exec(block)?.[1];
    assert.ok(grace, `${name} stop_grace_period exists`);
    assert.ok(graceSeconds(grace) >= 10 + 30 + 60 + 120 + 300, `${name} covers the retry ladder`);
    assert.match(block, /^ {4}restart:\s*["']?on-failure["']?\s*$/m, `${name} restart policy`);
    assert.doesNotMatch(block, /^ {4}restart:\s*["']?(?:always|unless-stopped)["']?\s*$/m);
  }
});

test("compose publishes control ports on host loopback and uses named state volumes", () => {
  const compose = read("compose.yaml");
  for (const [name, hostPort, containerPort, volume] of [
    ["live", "8787", "8787", "sisyphus-live"],
    ["canary", "8788", "8787", "sisyphus-canary"],
    ["paper", "8789", "8787", "sisyphus-paper"],
  ] as const) {
    const block = serviceBlock(compose, name);
    assert.match(
      block,
      new RegExp(`127\\.0\\.0\\.1:${hostPort}:${containerPort}`),
      `${name} host port is loopback-only`,
    );
    assert.match(block, new RegExp(`- ${volume}:/var/lib/sisyphus(?:\\s|$)`), `${name} named state volume`);
    assert.doesNotMatch(
      block,
      /^\s*-\s*(?:\.?\.?\/|~\/|\/mnt\/|[A-Za-z]:)[^:]*:\/var\/lib\/sisyphus/m,
      `${name} state must not be a host path`,
    );
  }
});

test("canary is source-pinned to testnet and container-only bind exposure is deliberate", () => {
  const compose = read("compose.yaml");
  const live = serviceBlock(compose, "live");
  const canary = serviceBlock(compose, "canary");
  for (const block of [live, canary]) {
    assert.match(block, /WEB_CONTROL_BIND_ADDRESS:\s*["']?0\.0\.0\.0["']?/);
    // Verified against a running daemon: a published port arrives from the
    // bridge gateway, not loopback. Without this the proxy's X-Forwarded-For
    // is discarded and the per-IP lockout becomes a global one.
    assert.match(
      block,
      /WEB_TRUST_PROXY_GATEWAY:\s*["']?true["']?/,
      "published-port NAT means XFF must be trusted from the gateway",
    );
  }
  assert.match(canary, /SISYPHUS_FORCE_TESTNET:\s*["']?true["']?/);
  assert.doesNotMatch(live, /SISYPHUS_FORCE_TESTNET/);
  // Amendment 2026-09-15: the paper instance is source-pinned to shadow mode
  // and reads its own env file; the live service carries neither pin.
  const paper = serviceBlock(compose, "paper");
  assert.match(paper, /SISYPHUS_FORCE_SHADOW:\s*["']?true["']?/);
  assert.match(paper, /env\/paper\.env/);
  assert.doesNotMatch(paper, /SISYPHUS_FORCE_TESTNET/, "paper runs on LIVE market data");
  assert.doesNotMatch(live, /SISYPHUS_FORCE_SHADOW/);
  assert.doesNotMatch(live, /env\/paper\.env/, "the live service must never load the read-only key file");
  assert.doesNotMatch(paper, /env\/live\.env/, "the paper service must never load the trading key file");
});

test("image build and bootstrap keep native modules compatible and seed the mounted state", () => {
  const dockerfile = read("Dockerfile");
  const entrypoint = read("scripts/docker-entrypoint.sh");
  assert.match(dockerfile, /^FROM node:[^\s]+ AS base$/m);
  assert.match(dockerfile, /^FROM base AS builder$/m);
  assert.match(dockerfile, /^FROM base AS runtime$/m);
  assert.match(dockerfile, /^ENTRYPOINT \[[^\n]+\]$/m, "exec-form ENTRYPOINT");
  assert.match(dockerfile, /^CMD \["node", "\/opt\/sisyphus\/dist\/index\.js"\]$/m);
  assert.match(dockerfile, /tini/);
  assert.match(entrypoint, /\/opt\/sisyphus\/defaults\/gridbot\.config\.json/);
  assert.match(entrypoint, /state_dir=\/var\/lib\/sisyphus/);
  assert.match(entrypoint, /state_config=\$state_dir\/gridbot\.config\.json/);
  // Verified by running the image: compose sets cap_drop: ALL, which removes
  // CAP_CHOWN and CAP_DAC_OVERRIDE. A root process could then neither chown the
  // state volume nor traverse it, since the image creates it 0700 sisyphus —
  // so a root bootstrap crash-loops. Privilege must be dropped in the image,
  // and seeding must work without it.
  assert.match(dockerfile, /^USER sisyphus$/m, "the image must not run as root");
  assert.match(
    dockerfile,
    /install -d -o sisyphus -g sisyphus[^\n]*\/var\/lib\/sisyphus/,
    "a fresh named volume inherits this ownership; that is what makes root unnecessary",
  );
  assert.match(
    entrypoint,
    /cp "\$seed_config" "\$state_config"/,
    "seeding must work without privilege, not merely be required",
  );
  // gosu only ever existed to drop privilege from a root entrypoint. With
  // USER sisyphus it became unreachable, while still shipping a 2024 Go
  // stdlib that accounted for 4 critical and 29 high CVEs — every golang
  // finding in the image.
  // Comments are prose, not behaviour: the entrypoint has to be able to record
  // WHY gosu was removed without that explanation failing the check.
  const entrypointCode = entrypoint.replace(/^\s*#.*$/gm, "");
  const dockerfileCode = dockerfile.replace(/^\s*#.*$/gm, "");
  assert.ok(!/gosu/.test(entrypointCode), "the entrypoint must not re-exec through gosu");
  assert.ok(!/gosu/.test(dockerfileCode), "gosu must not be installed");
  assert.ok(!/\bid -u\b/.test(entrypointCode), "there is one code path, not a root branch");
  // npm, npx, corepack and yarn are build-time tools. They ship in the base
  // image with their own bundled dependency tree (tar, brace-expansion,
  // ip-address, undici), which is the whole remaining npm-side CVE surface,
  // and the runtime runs `node dist/index.js` and nothing else.
  assert.match(dockerfile, /rm -rf \/usr\/local\/lib\/node_modules\/npm/, "npm is stripped at runtime");
  assert.match(dockerfile, /\/usr\/local\/bin\/npx/);
  assert.match(dockerfile, /corepack/);
});

test("backup destination is a different named volume from both protected state volumes", () => {
  const compose = read("compose.yaml");
  assert.match(compose, /^ {2}sisyphus-backups:\s*$/m);
  for (const name of ["live", "canary"] as const) {
    const block = serviceBlock(compose, name);
    assert.match(block, /- sisyphus-backups:\/var\/backups\/sisyphus/);
  }
  const readme = read("README.md");
  assert.match(readme, /docker compose exec -T live node .*--dir \/var\/backups\/sisyphus\/live/);
  assert.match(readme, /docker compose exec -T canary node .*--dir \/var\/backups\/sisyphus\/canary/);
});

test("docker build context cannot contain credentials or mutable state", () => {
  const ignore = read(".dockerignore");
  for (const pattern of [
    ".env",
    ".env.*",
    "env/*.env",
    "*.db*",
    "backups/",
    "dist/",
    "node_modules/",
    "*.log",
  ]) {
    assert.ok(ignore.split(/\r?\n/).includes(pattern), pattern);
  }
});

test("the boot unit has only four directives and delegates startup to compose", () => {
  const unit = read("scripts/sisyphus.service");
  const directives = unit
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("["));
  assert.deepEqual(directives, [
    "After=docker.service time-sync.target",
    "WorkingDirectory=/opt/sisyphus",
    "ExecStart=/usr/bin/docker compose up -d",
    "WantedBy=multi-user.target",
  ]);
});

test("runbook records Tailscale-only access, staged deploys, backup/restore, and container costs", () => {
  const readme = read("README.md");
  for (const required of [
    "tailscale serve https / http://127.0.0.1:8787",
    "Tailscale Funnel must not be enabled",
    "docker compose up -d --no-deps --force-recreate canary",
    "docker compose up -d --no-deps --force-recreate live",
    "stop_grace_period",
    "host shutdown",
    "journal",
    "SystemCallFilter",
    "docker compose cp",
    "npm run migrate -- export",
    "npm run migrate -- restore",
    "Binance API-key IP allow-list",
    "scripts/verify-tailscale.sh",
    "group:gridbot-operators",
    "tag:gridbot-vps",
    "denied_identity_https=blocked",
    "distinct_tailnet_alert_ips=yes",
    "cookie_SameSite=Strict",
  ]) {
    assert.ok(readme.includes(required), required);
  }
  assert.doesNotMatch(readme, /Caddy \(primary TLS proxy\)|nginx alternative|fail2ban|ufw allow 443\/tcp/);
});

test("the VPS verifier measures the private path and writes no credential material", () => {
  const verifier = read("scripts/verify-tailscale.sh");
  assert.notEqual(
    statSync(join(root, "scripts/verify-tailscale.sh")).mode & 0o111,
    0,
    "verifier is executable",
  );
  for (const required of [
    "tailscale serve status --json",
    "tailscale funnel status --json",
    "docker compose port",
    "docker inspect",
    "Content-Security-Policy",
    "X-Forwarded-For",
    "SameSite=Strict",
    "identity",
  ]) {
    assert.ok(verifier.includes(required), required);
  }
  assert.doesNotMatch(verifier, /source\s+.*env|cat\s+.*\.env|WEB_CONTROL_TOKEN/);
});

test("BUILD_SPEC records the Docker/systemd and Tailscale/public-proxy amendments", () => {
  const spec = read("BUILD_SPEC.md");
  assert.match(spec, /Amendment 2026-08-02 — Docker Compose deployment/);
  assert.match(spec, /amends 19\.5 and 21\.7/);
  assert.match(spec, /Amendment 2026-08-02 — Tailscale-only web control/);
  assert.match(spec, /amends 21\.2 and 21\.3a/);
});

test("runtime dependency lock remains exactly the four authorized packages", () => {
  const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["better-sqlite3", "ink", "react", "ws"]);
});

test("entrypoints let each Node process own the database-relative lock while flatten stays lock-free", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  assert.doesNotMatch(pkg.scripts["bot"]!, /flock|SISYPHUS_.*LOCK/);
  assert.doesNotMatch(pkg.scripts["bot:supervised"]!, /flock|SISYPHUS_.*LOCK/);
  assert.doesNotMatch(pkg.scripts["rotate"]!, /flock|SISYPHUS_.*LOCK/);
  assert.doesNotMatch(pkg.scripts["import"]!, /flock|SISYPHUS_.*LOCK/);
  assert.equal(pkg.scripts["flatten"], "node --env-file-if-exists=.env dist/flatten.js");
  assert.match(pkg.scripts["migrate"]!, /dist\/migration\.js/);
  assert.doesNotMatch(pkg.scripts["flatten"]!, /migrat|backup|lock|flock/);
});

test("every entrypoint that signs an exchange request loads .env", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  // Each of these calls loadCredentials and builds a signed BinanceRest. A
  // script missing the flag fails with "BINANCE_API_KEY is not set" on any
  // host that keeps its keys in .env — which is the documented setup, so the
  // command is simply unusable there. `migrate restore` shipped that way.
  for (const name of ["bot", "flatten", "rotate", "import", "migrate", "scan", "advise", "digest"]) {
    assert.match(
      pkg.scripts[name]!,
      /--env-file-if-exists=\.env/,
      `${name} signs exchange requests but does not load .env`,
    );
  }
});
