import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BinanceApiError } from "./binanceRest.js";
import {
  CREDENTIAL_CHECK_INTERVAL_MS,
  credentialRestrictionPayload,
  CredentialRestrictionVerifier,
  deriveCredentialRestriction,
} from "./credentials.js";
import { GridStore } from "./state.js";

function store(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-credentials-")), "test.db"));
}

function safeResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ipRestrict: true,
    createTime: 1_700_000_000_000,
    enableWithdrawals: false,
    enableInternalTransfer: false,
    permitsUniversalTransfer: false,
    enableVanillaOptions: false,
    enableReading: true,
    enableFutures: false,
    enableMargin: false,
    enableSpotAndMarginTrading: true,
    tradingAuthorityExpirationTime: 0,
    ...over,
  };
}

test("acceptance 2: a testnet 404 or unknown endpoint is unsupported and never verified or safe", async () => {
  const db = store();
  const verifier = new CredentialRestrictionVerifier({
    store: db,
    useTestnet: true,
    rest: {
      signed: async () => {
        throw new BinanceApiError(404, -1003, "Unknown endpoint", "/sapi/v1/account/apiRestrictions");
      },
    },
    onEvent: (kind, message) => db.addEvent(kind, message),
    now: () => 10_000,
  });
  try {
    await verifier.tick();
    const payload = verifier.snapshot();
    for (const property of Object.values(payload.properties)) {
      assert.equal(property.state, "unsupported");
      assert.equal(property.compliant, null);
      assert.notEqual(property.state, "verified", "unsupported must never be presented as safe");
    }
  } finally {
    db.close();
  }
});

test("acceptance 3: withdrawals enabled warns independently while the other properties stay verified", () => {
  const row = deriveCredentialRestriction(safeResponse({ enableWithdrawals: true }), 20_000, "live");
  assert.deepEqual(
    { state: row.withdrawalsState, compliant: row.withdrawalsCompliant },
    { state: "verified", compliant: false },
  );
  assert.deepEqual(
    { state: row.spotOnlyState, compliant: row.spotOnlyCompliant },
    { state: "verified", compliant: true },
  );
  assert.deepEqual(
    { state: row.ipRestrictedState, compliant: row.ipRestrictedCompliant },
    { state: "verified", compliant: true },
  );
});

test("acceptance 4: a response missing a required non-spot permission makes spot-only unsupported", () => {
  const response = safeResponse();
  delete response["permitsUniversalTransfer"];
  const row = deriveCredentialRestriction(response, 30_000, "live");
  assert.equal(row.spotOnlyState, "unsupported");
  assert.equal(row.spotOnlyCompliant, null);
  assert.notEqual(row.spotOnlyState, "verified");
  assert.equal(row.withdrawalsState, "verified", "independent understood fields survive");
  assert.equal(row.ipRestrictedState, "verified", "independent understood fields survive");
});

test("spot-only uses an allow-list: a new permission-like boolean is unsupported even when false", () => {
  const row = deriveCredentialRestriction(safeResponse({ crossAssetCollateral: false }), 31_000, "live");
  assert.equal(row.spotOnlyState, "unsupported");
  assert.equal(row.spotOnlyCompliant, null);
});

test("acceptance 5: an expired snapshot is stale with age and hides the last good value", () => {
  const payload = credentialRestrictionPayload(deriveCredentialRestriction(safeResponse(), 1_000, "live"), {
    nowMs: 15_000,
    freshnessMs: 10_000,
    useTestnet: false,
  });
  assert.equal(payload.ageMs, 14_000);
  assert.equal(payload.checkedAtMs, 1_000);
  for (const property of Object.values(payload.properties)) {
    assert.deepEqual(property, { state: "stale", compliant: null });
  }
});

test("loss of the persisted snapshot is unknown, never a reassuring default", () => {
  const payload = credentialRestrictionPayload(undefined, {
    nowMs: 50_000,
    freshnessMs: 10_000,
    useTestnet: true,
  });
  assert.equal(payload.checkedAtMs, null);
  assert.equal(payload.ageMs, null);
  for (const property of Object.values(payload.properties)) {
    assert.deepEqual(property, { state: "unknown", compliant: null });
  }
});

test("the derived credential snapshot survives a database restart without another exchange call", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-credentials-restart-")), "test.db");
  const first = new GridStore(path);
  const writer = new CredentialRestrictionVerifier({
    store: first,
    useTestnet: false,
    rest: { signed: async () => safeResponse() },
    onEvent: () => {},
    now: () => 55_000,
  });
  await writer.tick();
  first.close();

  const reopened = new GridStore(path);
  let outboundCalls = 0;
  const reader = new CredentialRestrictionVerifier({
    store: reopened,
    useTestnet: false,
    rest: {
      signed: async () => {
        outboundCalls += 1;
        throw new Error("snapshot read reached the exchange");
      },
    },
    onEvent: () => {},
    now: () => 56_000,
  });
  try {
    const payload = reader.snapshot();
    assert.equal(outboundCalls, 0);
    assert.equal(payload.checkedAtMs, 55_000);
    for (const property of Object.values(payload.properties)) {
      assert.deepEqual(property, { state: "verified", compliant: true });
    }
  } finally {
    reopened.close();
  }
});

test("regression: a credential snapshot reloaded under the other mode is unknown, not verified or stale", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-credentials-mode-")), "test.db");
  const first = new GridStore(path);
  const writer = new CredentialRestrictionVerifier({
    store: first,
    useTestnet: false,
    rest: { signed: async () => safeResponse() },
    onEvent: () => {},
    now: () => 55_000,
  });
  await writer.tick();
  first.close();

  const reopened = new GridStore(path);
  const reader = new CredentialRestrictionVerifier({
    store: reopened,
    useTestnet: true,
    rest: { signed: async () => safeResponse() },
    onEvent: () => {},
    now: () => 500_000_000,
  });
  try {
    const payload = reader.snapshot();
    assert.equal(payload.source.mode, "testnet");
    assert.equal(payload.checkedAtMs, null);
    assert.equal(payload.ageMs, null);
    for (const property of Object.values(payload.properties)) {
      assert.deepEqual(property, { state: "unknown", compliant: null });
      assert.notEqual(property.state, "verified");
      assert.notEqual(property.state, "stale");
    }
  } finally {
    reopened.close();
  }
});

test("acceptance 6: key material is absent from the endpoint snapshot, persisted row, and event log", async () => {
  const apiKey = "API_KEY_SENTINEL_4ab752";
  const apiSecret = "API_SECRET_SENTINEL_f93c81";
  const db = store();
  const verifier = new CredentialRestrictionVerifier({
    store: db,
    useTestnet: false,
    rest: {
      signed: async () => safeResponse({ apiKey, apiSecret }),
    },
    onEvent: (kind, message) => db.addEvent(kind, message),
    now: () => 60_000,
  });
  try {
    await verifier.tick();
    const fullOutput = JSON.stringify({
      endpoint: verifier.snapshot(),
      persisted: db.getCredentialRestriction(),
      events: db.recentEvents(100),
    });
    assert.ok(!fullOutput.includes(apiKey), "the full serialised output contains an API key");
    assert.ok(!fullOutput.includes(apiSecret), "the full serialised output contains an API secret");
  } finally {
    db.close();
  }
});

test("acceptance 8: a background failure is recorded once, does not retry tightly, and does not throw", async () => {
  const db = store();
  let outboundCalls = 0;
  let eventSeenResolve!: () => void;
  const eventSeen = new Promise<void>((resolve) => {
    eventSeenResolve = resolve;
  });
  const verifier = new CredentialRestrictionVerifier({
    store: db,
    useTestnet: false,
    rest: {
      signed: async () => {
        outboundCalls += 1;
        throw new Error("API_SECRET_SENTINEL must not escape");
      },
    },
    onEvent: () => {
      eventSeenResolve();
      throw new Error("event sink failure must not escape the timer");
    },
    now: () => 70_000,
  });
  try {
    assert.ok(CREDENTIAL_CHECK_INTERVAL_MS >= 3_600_000, "production interval is measured in hours");
    verifier.start();
    await eventSeen;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(outboundCalls, 1, "one scheduled tick makes one REST call and no immediate retry");
    assert.deepEqual(db.getCredentialRestriction(), {
      mode: "live",
      checkedAt: 70_000,
      withdrawalsState: "failed",
      withdrawalsCompliant: null,
      spotOnlyState: "failed",
      spotOnlyCompliant: null,
      ipRestrictedState: "failed",
      ipRestrictedCompliant: null,
    });
  } finally {
    verifier.stop();
    db.close();
  }
});
