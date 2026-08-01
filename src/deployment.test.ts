import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

test("the systemd unit isolates immutable code from its writable state", () => {
  const unit = readFileSync(join(root, "scripts", "sisyphus.service"), "utf8");
  for (const directive of [
    "User=sisyphus",
    "Group=sisyphus",
    "WorkingDirectory=/var/lib/sisyphus",
    "EnvironmentFile=/etc/sisyphus/env",
    "NoNewPrivileges=true",
    "PrivateDevices=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    "ReadWritePaths=/var/lib/sisyphus",
    "RestrictNamespaces=true",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
    "SystemCallArchitectures=native",
    "SystemCallFilter=@system-service",
  ]) {
    assert.match(unit, new RegExp(`^${directive}$`, "m"), directive);
  }
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/sisyphus\/dist\/index\.js$/m);
  assert.doesNotMatch(unit, /^MemoryDenyWriteExecute=/m);
  assert.doesNotMatch(unit, /^Environment=.*WEB_CONTROL_TOKEN/m, "the token belongs in EnvironmentFile");
});

test("the runbook documents every external layer and the forwarded-IP contract", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  for (const required of [
    "Exposing control of a trading process to the public internet",
    "openssl rand -hex 32",
    "Caddy (primary TLS proxy)",
    "nginx alternative",
    "fail2ban",
    "ufw allow 443/tcp",
    "X-Forwarded-For",
    "appears to come from `127.0.0.1`",
    "cannot start a stopped process",
    "old SELLs remain at their original prices",
  ]) {
    assert.ok(readme.includes(required), required);
  }
});

test("runtime dependency lock remains exactly the four authorized packages", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["better-sqlite3", "ink", "react", "ws"]);
});
