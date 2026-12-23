# DRAFT, NOT APPROVED — Paper trading agent and ±20% range trial

Drafted 2026-12-23 for the operator to approve, change or reject. Nothing here
is in force and no code exists. If approved, the text below moves into
`BUILD_SPEC.md` as a dated amendment and this file is deleted.

## Amendment (date on approval) — Paper trading agent and ±20% range trial (amends Section 3, 11.10, 11.12, 11.16, 12.0 and 12.2)

Section 2 is not touched. `useTestnet`, the Layer 2 halts and every order path of
the real bot are unchanged.

### 1. What changes in the "no LLM" rule

The ban stays for live, canary, testnet, the paper service, rotation, the
scanner and the autopilot. One exception: **one variant in the shadow lab may be
steered by an LLM, with simulated fills only.** A good result does not
authorize anything beyond the lab. That would need its own amendment.

Rebuttal required by 18.4 (17.3 re-read; its refusal of martingale and DCA stands):

- The ban exists because decisions must be auditable and replayable. In the lab
  a bad decision costs no money, so the harm it prevents is absent there.
- Replay is weakened, and this does not hide it. The same input can give a
  different answer. What can be replayed is the recorded answer: the exact input
  and output are stored, and the rules that apply them are deterministic.
- Backtests cannot answer the question, because the model may already know what
  past prices did. Only new data counts.

### 2. The variants

All three start together, on one USDT pair, with live market data, simulated
fills and the same capital, order size, 10 grids, fee and halts.

| Variant | Range                 | Steered by                     |
| ------- | --------------------- | ------------------------------ |
| `rules` | ±8% around the price  | rules only                     |
| `wide`  | ±20% around the price | rules only                     |
| `agent` | starts at ±20%        | the same rules, plus the agent |

`rules` stands in for today's bot. `wide` tests the range width. `agent` against
`wide` tests the agent alone.

Every variant re-centres at its own current width when 13.3 RR1–RR6 pass. The
lab does not re-range today, so without this a three-month trial would only
measure which fixed range the price happened to stay in. RR6 is kept as it
is, so a variant holding coin that no level can sell does not re-centre until
that coin is sold.

### 3. One lab mechanism: halt and rebuild

A range change, a pause and a restart all use the same path: halt the variant
(which cancels its orders and keeps held coin as PENDING_PAIR), then rebuild it
from its own database. Held coin follows Amendment 2026-12-23 item 3: it is
never offered below cost, and is held if the new range does not cover it.

- **Restart keeps held coin (defect fix).** Today a lab restart expires the
  simulated SELLs and never replaces them, so held coin is stranded. Leftover
  protective SELLs become PENDING_PAIR before their rows are expired. The paper
  service has the same startup code and gets the same fix.
- **Stale data no longer ends the trial.** Today one stale feed halts every
  variant until someone restarts the lab. The lab will exit with an error
  instead, and a new `lab` service in `compose.yaml` restarts it. No such
  service exists today.
- **A Layer 2 halt is final.** It is stored, survives restarts, and the variant
  stays halted to the end of the trial, valued at the market price.
- The current width, bounds and pause are stored and restored.

### 4. What the agent can do

It is called at 00:00, 06:00, 12:00 and 18:00 UTC and picks one action:

- `keep`: change nothing.
- `pause_buys`: cancel resting buys and place no new ones. Held coin can still sell.
- `resume_buys`: allow buys again. The regime gate must still be green.
- `set_range`: re-centre at ±8%, ±12% or ±20%. RR3–RR6 must pass: at least 48
  hours apart, at most 4 in 30 days shared with the automatic ones, the new top
  covers average cost, and not near a halt.

It cannot set prices or order sizes, choose a pair, sell held coin, or change or
clear a halt. A disallowed action is logged as refused and nothing changes.

### 5. What the agent sees

Daily candles for 90 days and hourly candles for 48 hours, the regime gate
readings, its own state (width, position in range, held coin, unrealized and
realized profit, changes left) and its last five decisions. Prices are sent as a
percentage of the current price and money as a percentage of capital. The pair,
account details, keys and the other variants' results are not sent. No news,
social media, web access or tools: planted text could steer it.

### 6. The call

- Anthropic Messages API over built-in `fetch`, so no new dependency. Model
  `claude-opus-5-6`, effort `medium`, `max_tokens` 8000. The model, prompt and
  effort are fixed for the whole trial; changing any of them restarts it.
- The answer is JSON matching a fixed schema: `action`, `widthPct` (8, 12, 20 or
  null) and `reason`. Code checks it again before use.
- One attempt, 120-second timeout, no retry. A timeout, HTTP error, invalid
  answer or any `stop_reason` other than `end_turn` means `keep`. No fallback
  model: a second model's decisions would blur the result.
- The call never blocks market data or the engines.
- Three failures in a row lift an agent pause, so an outage cannot leave the
  variant stuck. It then runs exactly like `wide` at its current width.
- A 25 USD monthly cap, checked before each call against recorded usage plus the
  most the next call can cost. At the cap, calls stop until the next month.

### 7. Security

- The key is `ANTHROPIC_API_KEY`, read from the environment of the lab process
  only. It is never in config, a database, a log or an error message. Use a
  separate key with a spending limit set at the provider.
- The lab still holds no Binance key. Its gateway can only simulate.
- `api.anthropic.com` is the one new outbound host, and the only exception to
  11.12. If no variant is named as the agent, no call is made.

### 8. Records and report

Each call is stored as an event in the agent's database: time, model, full
input, raw answer, action, applied or refused and why, tokens and cost.

`npm run lab -- --report` adds, per variant: total profit (realized plus
unrealized), largest drawdown, cycles, days halted and re-ranges. For the agent
it also shows calls, failures, refusals, and profit before and after API cost.

### 9. Decision rule, fixed before the start

- Read the result once, at 90 days. If the leading variant has under 30 cycles,
  extend once to 120 days. Still under 30 means no result.
- `wide` passes if its total profit beats `rules` and its largest drawdown is no
  worse. Adopting ±20% on the real bot is then a separate amendment, because
  re-ranges would have to keep that width.
- `agent` passes only if it beats both `wide` and `rules` after API cost, with a
  drawdown no worse than `wide`. A pass allows a second trial, not live use.
- One 90-day run on one pair is a screening test, not proof.

### 10. Tests

Each needs a test that fails when the rule is broken: held coin survives a
restart, a pause and a range change with exactly one SELL; a pause leaves no
resting buys; a Layer 2 halt survives a restart; every failure in item 6 means
`keep`; refused actions change nothing; the spending cap stops the call; the key
never appears in a log, event or error; the real bot cannot load the agent.

### 11. Not included

Live or testnet orders by the agent, choice of pair, news input, more than one
agent, a web page for it, and agent runs in the backtester.

Build order: 83. Halt and rebuild, restart and stale-data fixes (item 3). 84.
±8% and ±20% variants with re-centring, and the report (items 2, 8, 9). 85. The
agent (items 4 to 8).
