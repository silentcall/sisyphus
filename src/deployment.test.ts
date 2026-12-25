import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function serviceBlock(compose: string, name: "live" | "canary" | "paper" | "lab" | "trend"): string {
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

test("the lab service holds no exchange key and restarts after a stale feed", () => {
  const compose = read("compose.yaml");
  const lab = serviceBlock(compose, "lab");
  assert.match(lab, /^ {4}restart: on-failure$/m);
  // A required env_file outside a profile would fail `docker compose up -d` at boot for every service.
  assert.match(lab, /^ {4}profiles: \[lab\]$/m);
  assert.match(lab, /dist\/lab\.js[\s\S]*--live-data/);
  assert.match(lab, /env_file:\n\s*- env\/lab\.env\n(?!\s*- env)/);
  assert.match(lab, /- sisyphus-lab:\/var\/lib\/sisyphus/);
  assert.doesNotMatch(lab, /ports:/);
  for (const name of ["live", "canary", "paper"] as const) {
    assert.doesNotMatch(serviceBlock(compose, name), /^\s*- (?:env\/lab\.env|sisyphus-lab)/m);
  }
});

test("the trend trader has its own key and state, and never starts with the other services", () => {
  const compose = read("compose.yaml");
  const trend = serviceBlock(compose, "trend");
  assert.match(trend, /^ {4}profiles: \[trend\]/m);
  assert.match(trend, /^ {4}restart: unless-stopped/m, "it must come back after a reboot");
  assert.match(trend, /^ {4}stop_grace_period: 20m/m, "a sale must not be cut off halfway");
  assert.match(trend, /env_file:\n\s*- env\/trend\.env\n(?!\s*- env)/);
  assert.match(trend, /- sisyphus-trend:\/var\/lib\/sisyphus/);
  assert.deepEqual(
    trend.match(/^ {6}- "[^"]*:\d+"$/gm),
    ['      - "127.0.0.1:8790:8790"'],
    "private port only",
  );
  for (const name of ["live", "canary", "paper", "lab"] as const) {
    assert.doesNotMatch(serviceBlock(compose, name), /^\s*- (?:env\/trend\.env|sisyphus-trend)/m);
  }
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

test("the operator scripts refuse paper, require --live, and name exactly one service", () => {
  const recenter = read("scripts/recenter.sh");
  const start = read("scripts/start.sh");

  // paper is pinned to shadow mode with a live key; rotate has no shadow guard.
  assert.match(recenter, /if \[ "\$svc" = paper \]; then\n\s*echo "refusing/);
  // Neither script may reach the live trader without the explicit flag.
  for (const script of [recenter, start]) {
    assert.match(
      script,
      /"\$svc" = live \] && \[ "\$allow_live" -ne 1 \]|refusing to start 'live' without --live/,
    );
  }
  // --live with no service name must not silently fall through to the canary.
  assert.match(recenter, /--live needs an explicit service name/);
  // A second service name is a typo on a tool that flattens; last-wins is not ok.
  assert.match(recenter, /refusing: name one service/);
});

test("recenter probes the ledger only after the engine is stopped", () => {
  const recenter = read("scripts/recenter.sh");
  const stop = recenter.indexOf("docker compose stop");
  const probe = recenter.indexOf("--input-type=module");
  // The header comment also mentions the CLI, so match the real invocation.
  const rotate = recenter.indexOf("node /opt/sisyphus/dist/rotate.js --rerange");
  assert.notEqual(stop, -1);
  assert.notEqual(probe, -1);
  assert.notEqual(rotate, -1);
  // Stage B persists rotation plans from inside the running engine, and
  // GridStore's constructor runs DDL. Probing before the stop is both a
  // time-of-check/time-of-use race and a concurrent writer.
  assert.ok(stop < probe, "the stop precedes the rotation probe");
  assert.ok(probe < rotate, "the probe precedes the re-range");
});

test("recenter verifies the image revision against HEAD and never trusts an unstamped live image", () => {
  const recenter = read("scripts/recenter.sh");
  const dockerfile = read("Dockerfile");
  const compose = read("compose.yaml");

  // The stamp has to exist in the image for the check to mean anything.
  assert.match(dockerfile, /ARG SISYPHUS_BUILD_SHA=unknown/);
  assert.match(dockerfile, /ENV SISYPHUS_BUILD_SHA=\$SISYPHUS_BUILD_SHA/);
  for (const name of ["live", "canary", "paper"] as const) {
    assert.match(serviceBlock(compose, name), /SISYPHUS_BUILD_SHA/, `${name} passes the build arg`);
  }

  assert.match(recenter, /git rev-parse HEAD/);
  assert.match(recenter, /an unverifiable image will not be used against live/);
  assert.match(recenter, /the image was built from \$build but HEAD is \$head_sha/);
});

test("the compose-override guard never echoes a value, even on a line that merely mentions a key", () => {
  // Text assertions gave false confidence here once: a `sed s///` without -n/p
  // passes non-matching lines through, so a secret sharing a line with a risky
  // word leaked verbatim. Drive the real function instead.
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  try {
    writeFileSync(
      join(dir, "compose.override.yaml"),
      [
        "services:",
        "  canary:",
        "    environment:",
        '      - "BINANCE_API_SECRET=s3cr3tVALUE"   # keeps env_file parity',
        "",
      ].join("\n"),
    );
    const guard = join(root, "scripts/compose-guard.sh");
    const out = spawnSync(
      "bash",
      ["-c", `cd ${JSON.stringify(dir)} && . ${JSON.stringify(guard)} && warn_compose_override`],
      { encoding: "utf8" },
    );
    const printed = `${out.stdout}${out.stderr}`;
    assert.ok(!printed.includes("s3cr3tVALUE"), "no value is ever printed");
    assert.match(printed, /line 3: environment/, "the key and its line are named");
    assert.equal(out.status, 1, "a risky key makes the guard return non-zero");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recenter gates on the image revision before anything opens the ledger", () => {
  const recenter = read("scripts/recenter.sh");
  const gate = recenter.indexOf("checking the image revision");
  const open = recenter.indexOf("new state.GridStore");
  const rotate = recenter.indexOf("node /opt/sisyphus/dist/rotate.js --rerange");
  assert.notEqual(gate, -1);
  assert.notEqual(open, -1);
  // GridStore's constructor migrates and stamps schemaVersion forward. Opening
  // the ledger with a NEWER-than-HEAD image before the gate would migrate it,
  // and the older rebuild the script then demands could never open it again.
  assert.ok(gate < open, "the build gate precedes any ledger open");
  assert.ok(open < rotate, "the ledger probe precedes the re-range");
});

test("recenter arms the stopped-and-not-restarted trap before it stops anything", () => {
  const recenter = read("scripts/recenter.sh");
  const armed = recenter.indexOf("\nstopped=1");
  const stop = recenter.indexOf('docker compose stop "$svc"');
  assert.notEqual(armed, -1);
  assert.notEqual(stop, -1);
  // A stop that halts the container and THEN returns non-zero must still warn.
  assert.ok(armed < stop, "stopped=1 is set before the stop runs");
});

test("the build helper always stamps, because all services share one image tag", () => {
  const build = read("scripts/build.sh");
  const compose = read("compose.yaml");
  assert.match(build, /SISYPHUS_BUILD_SHA="\$sha" docker compose build/);
  // A bare `docker compose build` stamps "unknown" over the shared tag, which
  // de-stamps live as well; the scripts must not recommend it.
  const tags = compose.match(/image: sisyphus:local/g) ?? [];
  assert.equal(tags.length, 5, "every service shares one tag");
  const start = read("scripts/start.sh");
  assert.match(start, /scripts\/build\.sh/, "start.sh points operators at the stamping helper");
  assert.match(start, /missing env\/lab\.env.*Never put a Binance key there/);
  assert.match(start, /de-stamps the shared sisyphus:local tag/, "and says why a bare build is wrong");
});

test("both override-spellings that Docker honours are gitignored", () => {
  const ignore = read(".gitignore");
  assert.match(ignore, /^compose\.override\.yaml$/m);
  assert.match(ignore, /^compose\.override\.yml$/m);
});

test("start and recenter share one held per-service lock that ignores the caller's TMPDIR", () => {
  const recenter = read("scripts/recenter.sh");
  const start = read("scripts/start.sh");
  const guard = read("scripts/compose-guard.sh");
  assert.ok(
    !/TMPDIR:-/.test(
      guard
        .split("\n")
        .filter((l) => !l.trimStart().startsWith("#"))
        .join("\n"),
    ),
  );
  assert.ok(
    recenter.indexOf('acquire_service_lock "$svc" recenter') < recenter.indexOf('docker compose stop "$svc"'),
    "recenter locks before it stops anything",
  );
  assert.ok(
    start.indexOf('acquire_service_lock "$svc" start') <
      start.indexOf('docker compose up -d --no-deps "${services[@]}"'),
    "start locks before, and holds across, docker compose up",
  );

  // Behaviour, not text: one shell holds the lock, a second shell with a
  // different TMPDIR must be refused, and the lock frees when the holder exits.
  const guardPath = join(root, "scripts/compose-guard.sh");
  const svc = "deployment-test-lock";
  const script = [
    `( . ${JSON.stringify(guardPath)}; acquire_service_lock ${svc} hold && sleep 2 ) &`,
    "holder=$!; sleep 0.7",
    `( TMPDIR=/tmp/elsewhere; . ${JSON.stringify(guardPath)}; acquire_service_lock ${svc} contend ) 2>/dev/null; echo "contended=$?"`,
    "wait $holder",
    `( . ${JSON.stringify(guardPath)}; acquire_service_lock ${svc} after ) 2>/dev/null; echo "after=$?"`,
  ].join("\n");
  try {
    const out = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    assert.match(out.stdout, /contended=1/, "a second holder is refused while the first holds it");
    assert.match(out.stdout, /after=0/, "the lock is free once the holder exits");
  } finally {
    rmSync(join(root, ".run/locks", `${svc}.lock`), { force: true });
  }
});

test("recenter's safety probes fail closed on a non-zero exit or a malformed marker", () => {
  const recenter = read("scripts/recenter.sh");
  const code = recenter
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  // Piping docker into sed with a trailing `|| true` let a container that
  // printed a marker and then failed pass as success.
  assert.ok(!/tail -1 \|\| true\)/.test(code), "no docker probe swallows its exit status");
  assert.match(code, /run_probe BUILD /);
  assert.match(code, /run_probe ROTATION /);
  assert.match(code, /the \$marker probe exited \$status/);
  assert.match(code, /expected one \$marker line from the probe, got \$count/);
});

test("the build stamp records a dirty tree, and recenter refuses such an image for live", () => {
  const build = read("scripts/build.sh");
  const recenter = read("scripts/recenter.sh");
  // A clean tree at recenter time proves nothing if the build saw edits since stashed.
  assert.match(build, /sha="\$sha-dirty"/);
  assert.match(recenter, /build_sha=\$\{build%-dirty\}/);
  assert.match(
    recenter,
    /\[ "\$build_dirty" -eq 1 \] && \[ "\$svc" = live \]; then\n\s*#[^\n]*\n\s*echo "refusing: this image was built from a dirty tree/,
  );
  assert.match(recenter, /\[ "\$build_sha" != "\$head_sha" \]/, "the commit part is still compared to HEAD");
});

test("recenter's exit report distinguishes a rotation that had started from one that never ran", () => {
  const recenter = read("scripts/recenter.sh");
  const started = recenter.indexOf("\nrotate_started=1");
  const rotate = recenter.indexOf("node /opt/sisyphus/dist/rotate.js --rerange");
  assert.ok(started !== -1 && started < rotate, "the flag is set before rotate runs");
  // The engine refuses to start while a rotation is in progress (index.ts), so
  // telling the operator to run start.sh after a partial rotate is wrong.
  assert.match(recenter, /Do NOT start the bot; resume or/);
  assert.match(recenter, /rotate\.js never ran, so no orders were cancelled/);
  assert.doesNotMatch(recenter, /Nothing was written unless rotate printed/);
});

test("review: recenter checks the image revision BEFORE stopping, so a stamp refusal never takes live down", () => {
  const recenter = read("scripts/recenter.sh");
  const gate = recenter.indexOf("run_probe BUILD ");
  const stop = recenter.indexOf('docker compose stop "$svc"');
  const ledger = recenter.indexOf("run_probe ROTATION ");
  assert.ok(gate !== -1 && stop !== -1 && ledger !== -1);
  assert.ok(gate < stop, "the revision gate runs while the instance is still up");
  assert.ok(stop < ledger, "the ledger is still only opened after the stop");
});
