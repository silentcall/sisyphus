import { test } from "node:test";
import assert from "node:assert/strict";

import { TelegramAlerts } from "./alerts.js";

const TOKEN = "12345:SECRET-BOT-TOKEN";

function mockFetch(status: number | "throw") {
  const calls: { url: string; body: string }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (status === "throw") throw new TypeError("fetch failed");
    calls.push({ url: String(input), body: String(init?.body) });
    return new Response("{}", { status });
  }) as typeof fetch;
  return { fetchFn, calls };
}

test("sends a message to the right chat", async () => {
  const { fetchFn, calls } = mockFetch(200);
  const alerts = new TelegramAlerts({ enabled: true, botToken: TOKEN, chatId: "777", fetchFn });
  assert.equal(await alerts.send("HARD HALT: test"), true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.url.includes(`/bot${TOKEN}/sendMessage`));
  const body = JSON.parse(calls[0]!.body) as { chat_id: string; text: string };
  assert.equal(body.chat_id, "777");
  assert.equal(body.text, "HARD HALT: test");
});

test("HTTP failure returns false and the event never contains the token", async () => {
  const { fetchFn } = mockFetch(403);
  const events: string[] = [];
  const alerts = new TelegramAlerts({
    enabled: true, botToken: TOKEN, chatId: "777", fetchFn, onEvent: (m) => events.push(m),
  });
  assert.equal(await alerts.send("x"), false);
  assert.equal(events.length, 1);
  assert.ok(events[0]!.includes("403"));
  assert.ok(!events[0]!.includes(TOKEN), "token must never leak into events");
});

test("network failure is swallowed — never throws, never crashes the engine", async () => {
  const { fetchFn } = mockFetch("throw");
  const events: string[] = [];
  const alerts = new TelegramAlerts({
    enabled: true, botToken: TOKEN, chatId: "777", fetchFn, onEvent: (m) => events.push(m),
  });
  assert.equal(await alerts.send("x"), false);
  assert.ok(!events[0]!.includes(TOKEN));
});

test("disabled or missing credentials -> no network call at all", async () => {
  const { fetchFn, calls } = mockFetch(200);
  const disabled = new TelegramAlerts({ enabled: false, botToken: TOKEN, chatId: "777", fetchFn });
  const noCreds = new TelegramAlerts({ enabled: true, botToken: null, chatId: null, fetchFn });
  assert.equal(await disabled.send("x"), false);
  assert.equal(await noCreds.send("x"), false);
  assert.equal(calls.length, 0);
});
