# Sisyphus control panel design

## 2026-12-25 Trading bots, tightened

Same tokens, less height: Home is a quarter shorter and New bot fits one laptop screen.

- **Charts:** the names and the scale have their own room beside the lines, so they no longer cover the newest
  prices, and the legends are gone. The words of a reading take the place of the dates while it lasts.
- **Facts:** name above number, in two or three columns, instead of one full-width row each.
- **Red:** a filled red button appears only as the last step of a sale. "Sell everything" on the Safety card
  is red text like "Sell and stop", because a filled band means that something is wrong now.
- **New bot:** the second price chart is gone, and a whole table row chooses its coin.
- **Phones:** the four pages are a bar at the bottom, except on short or zoomed screens.

## 2026-12-25 Trading bots (`trend.html`)

The trader now runs several bots, so the page no longer has one state to open with.
It opens with what they earned together, in a sentence, and what the same money in BTC
would have done. A failure or stop is a filled band above every page; nothing else is
filled except "Sell everything". Four pages under one row of pills: Home, New bot, By hand
and History. One chart function draws every line chart: names at the line ends,
pushed apart when they meet, lines that differ by dash as well as colour, the moment under
the pointer or arrow keys in words below, and a table. Checked in headless Chromium
at 1360 and 390 wide, light and dark.

## 2026-12-24 Trend trader page (`trend.html`)

A second page for a second program, on the same tokens and components. The trend
trader is in one state at a time, so the page opens with that state as a sentence
("Holding BTC", "Waiting to buy") instead of a price; only a state that needs the
operator is filled. The one chart is the strategy itself: the price against its
50-day average, with the stop-loss. The three lines differ by dash as well as colour,
and the day under the pointer is also written out below. Checked in headless
Chromium at 1360 and 390 wide, light and dark.

## 2026-09-17 Section 24 stage 2 — set up like a mature bot

Grid settings gained two buttons. "Use suggested range" fills the range from
the latest saved scan for the running symbol, names the scan's age, refuses a
stale or missing row, and never saves. "Backtest these settings on the last 7
days" starts a background replay and shows completed grids, net after fees,
fees, worst drop on held coin, time outside the range and time buying was
paused, always with the optimistic-fills caveat beneath and in the form's own
words. Both were checked in headless Chrome over the canary ledger; the
suggestion is what exposed the capped candidates list dropping the incumbent.

## 2026-09-17 Section 24 stage 1 — reads like a mature bot

The Bot page now carries what grid products show about a running bot. A health
strip under the headline gives data freshness, engine state, order-update
stream, market gate, loss budget used and API weight, each with a tone; API
weight is shown but never judged, because the engine holds no limit to judge
it against. The two stream cards became one Activity card with Orders (sells
above buys, distance from price, age; orders from an earlier generation are
labelled as left from the previous grid, never with a current level number),
Cycles (each buy-then-sell with its net after fees; unvalued fees flagged),
Fills, and a Log in plain sentences. The sentence mapping falls back to the raw
text for anything it does not know, keeps the raw text as the row's title, and
never touches the Logs route, which stays the raw record. Rendered and checked
over the canary ledger at 1440 wide.

## 2026-09-17 one page: grid and settings side by side

Grid products put the settings beside the chart and show what they mean
before you commit. This page split watching (Overview) from acting (Config),
and the operator could not find where to change the grid or how orders get
placed. The Bot tab now opens on the ladder with Grid settings beside it: a
three-step note saying the bot places every order itself, the five grid
fields, a preview (gap, profit per completed grid after fees, most the grid
can use, whether the price lets the bot start), risk limits under a fold, and
Save then Restart to apply. The server's geometry refusal is a warning
directly above Save, because it is the reason a save will be refused. Captions
under settings say "in use" unless the saved value differs. Tools holds the
research cards. Rendered and checked at 1440 wide; spec amendment in 23.

## 2026-09-17 first real render — what it showed and what changed

The page was rendered for the first time on 2026-09-17: the real server and
page, fed from a copy of the canary ledger, screenshotted by headless Chrome
at 1440 wide. It showed four defects no test could see:

- The kill switch was a full-width Safety card, the loudest thing after the
  price, reading as an alarm while nothing was wrong. It now sits in the
  masthead beside Sign out, still outside every routed panel, still routed
  through the server's confirmation; the phase note stays global.
- `.figure-risk .figure-value` outranked the tone classes, so an unrealized
  gain rendered grey and a loss-budget warning could never show its colour.
- Result figures were set at 9rem columns and 1.2rem, so compound values
  broke every few words. Now 11.5rem columns, 1.05rem, balanced wrapping; the
  ladder and the Result card both fit the first 900px.
- A series with one value (a ledger's first day) is a lone `M x y`, which a
  stroke cannot draw, so both charts looked empty. Lone values are now dots.

Two things that looked wrong were not: the charts are sparse because the
canary ledger is one day old, and an apparent overflow at phone width was
Chrome refusing a window narrower than about 485px. Total PnL appears in both
the masthead and the Result card because 23.1 and the 2026-09-15 reshape each
require it; removing either needs a spec decision.

## 2026-09-17 colour axes — one meaning per hue

The 2026-09-15 palette gave three tokens two jobs each. Gold meant profit and
a healthy verdict; red meant loss and alarm; coral meant a resting sell and a
warning. Sell and alarm sat 17 degrees of hue apart at the same lightness, so
a ladder of resting sells read as a column of warnings, and a healthy bot
losing money looked much like a broken bot making it.

Colour now runs on three separate axes:

| Axis  | Tokens                                              | Means                                       |
| ----- | --------------------------------------------------- | ------------------------------------------- |
| Money | `--gain #4cc38a`, `--loss #f2685f`                  | the sign of a money figure, nothing else    |
| State | `--ok #5ec8d8`, `--warn #d8a84a`, `--alarm #f4726a` | warn and alarm stay filled chips            |
| Side  | `--buy #8f9de2`, `--sell #c19bd8`                   | order side; ladder position already says it |

`--primary #dfe5ee` is the primary button, which used to be the buy colour.
The equity line is `--text`: it is money over time and can be either sign.
`--loss` and `--alarm` share red on purpose; alarm is never a bare figure.

Measured, same formula as below. Every distinct role pair is at least 36
degrees apart (the page test enforces 30); the closest are loss and warn
at 36, then ok and gain at 37. Text contrast on `--slab`: gain 7.73:1, loss 5.64:1,
ok 8.74:1, warn 7.84:1, buy 6.59:1, sell 7.29:1; loss on `--slab-hi` is the
floor at 4.96:1. `--void` on primary 14.82:1, on warn 8.60:1.

Two ideas from the 2026-09-16 comparison with Pionex and OctoBot were NOT
adopted, because Section 23 already decided against them with reasons: the
headline stays Total PnL (23.1, not grid or strategy profit), and nothing is
annualized (23.1, 23.8). Not verified in a browser.

## 2026-09-15 reshape — the instrument strip

The page answers two questions in order, is the bot fine and is it making
money, then lets the operator act. The reshape puts both answers in one
strip at the top at the same scale: the market price on the left, total PnL
(realized plus unrealized) on the right. Money is the aim, so it is no longer
a figure below the fold. That strip is where the page spends its boldness;
everything beneath it is quiet.

Tokens (all text pairs re-measured by the page test, every one above 4.5:1):
`--void #0e1218` behind the page, `--slab #161c25` panels, `--slab-hi
#1f2733` raised controls, `--text #f1f0ea`, `--text-dim #a9b3c2`,
`--text-faint #8a98ab`, buy `--buy #6cc3b2` (sea glass), sell `--sell
#f09a6e` (coral), money `--ok #e6c76b` (gold, deliberately not green),
`--alarm #f4726a`, `--live #6fd6de`. Lines `#6b7890` and `#5d6a80` clear
3:1 as information.

One typeface, the system sans, at a scale of 0.8 / 0.85 / 0.92 / 1.02 / 1.2 /
1.9 / 4.25rem with tabular, slashed-zero numerals everywhere. Weight carries
hierarchy, not a second face: monospace survives only where text is code
(order ids, the raw report). Titles are sentences in sentence case; the line
beneath each title says where its numbers come from, in words. There are no
uppercase labels, no tracked eyebrows and no middle-dot strings.

Panels have no borders and a 14px radius; controls are 8px; rows are flat.
Radius encodes hierarchy. The Result card's headline sits on the one
structural hairline in the panel. The nav is a pill group. LIVE is a 2px
cyan hairline across the top of the page, a fact rather than an alarm.

At 64rem the Overview is a 12-column grid: the ladder is a sticky
instrument in the left four columns; result, equity and price read down
the right eight; the day table runs full width; the two live streams close
the page side by side. Below that width everything stacks in the one source
order described in the earlier record. The only motion is the heartbeat.

Not verified in a browser: this reshape was checked by the page's
structural and contrast tests only.

## Earlier record (kept for the measured history)

This page is a dark, system-font operations surface. It has no remote assets,
framework, or build step. Price and operational verdict lead; the ladder is the
primary instrument; results, streams, and controls follow in one semantic DOM
order.

## Tokens and contrast

The palette uses `#0a0c11` (`--void`) behind the page, `#12161f` (`--slab`)
behind cards, and `#1a1f2b` (`--slab-hi`) for raised controls. Foregrounds are
`#eceae7` (`--text`), `#98a0b2` (`--text-dim`), and `#7f899d`
(`--text-faint`). The informative line token is `#626b7d`; the secondary
separator is `#5b6476` (`--line-soft`). Both clear 3:1 against every adjacent
surface where they are used.

Ratios were calculated from sRGB relative luminance using
`(Llighter + 0.05) / (Ldarker + 0.05)`. The two failing tokens changed as
follows:

| Pair                         |            Before |             After |     Requirement |
| ---------------------------- | ----------------: | ----------------: | --------------: |
| `--text-faint` / `--slab`    | `#5f6779`, 3.19:1 | `#7f899d`, 5.14:1 |      4.5:1 text |
| `--text-faint` / `--void`    | `#5f6779`, 3.45:1 | `#7f899d`, 5.56:1 |      4.5:1 text |
| `--text-faint` / `--slab-hi` | `#5f6779`, 2.90:1 | `#7f899d`, 4.68:1 |      4.5:1 text |
| `--line` / `--slab`          | `#232936`, 1.24:1 | `#626b7d`, 3.38:1 | 3:1 information |
| `--line` / `--void`          | `#232936`, 1.34:1 | `#626b7d`, 3.65:1 | 3:1 information |
| `--line` / `--slab-hi`       | `#232936`, 1.13:1 | `#626b7d`, 3.07:1 | 3:1 information |

The other text pairings in use also clear 4.5:1:

| Foreground / background   |   Ratio |
| ------------------------- | ------: |
| `--text` / `--slab`       | 15.07:1 |
| `--text` / `--slab-hi`    | 13.72:1 |
| `--text` / `--slab-hover` | 11.86:1 |
| `--text-dim` / `--slab`   |  6.90:1 |
| `--text-faint` / `--slab` |  5.14:1 |
| `--buy` / `--slab`        |  6.62:1 |
| `--sell` / `--slab`       |  6.82:1 |
| `--alarm` / `--slab`      |  5.03:1 |
| `--alarm` / `--slab-hi`   |  4.58:1 |
| `--alarm` / `--void`      |  5.44:1 |
| `--ok` / `--slab`         |  8.08:1 |
| `--ok` / `--void`         |  8.73:1 |
| `--live` / `--void`       |  9.63:1 |
| `--void` / `--buy`        |  7.15:1 |
| `--void` / `--buy-hover`  |  7.92:1 |
| `--void` / `--alarm`      |  5.44:1 |
| `--void` / `--sell`       |  7.37:1 |
| `--void` / `--text`       | 16.29:1 |

Buy, sell, alarm, live, and focus marks also exceed 3:1 against their adjacent
surfaces. `--line-soft` measures 3.04:1 on `--slab` and 3.29:1 on `--void`.
The automated page test re-measures the token pairs rather than trusting this
table.

## Type and information rank

System sans carries prose and controls; system monospace carries price,
quantities, time, mode, and aligned decimals. The base is 15px/1.5. Section and
field labels are 0.66–0.7rem uppercase, supporting data is 0.72–0.85rem, normal
controls and verdicts are 0.9–1rem, figures begin at 1.15–1.4rem, today's net
is 1.8–2.4rem, and market price is 3–4.5rem.

The result order and scale answer three questions in sequence: what the bot
earned, what it is risking, and what it holds. Lifetime and cycle counts stay
secondary. Negative financial numerals remain red; category borders are
neutral so they do not invent a health state.

## Colour law and operational states

| Treatment                 | Meaning                                    |
| ------------------------- | ------------------------------------------ |
| Red surface or border     | Intervene now, or a destructive affordance |
| Red numerals only         | Negative financial value                   |
| Amber                     | Degraded, paused, or stale                 |
| Green                     | Healthy, or positive financial value       |
| Cyan                      | LIVE real-money context                    |
| Blue below / orange above | Buy and sell geometry in the grid          |

The ladder deliberately diverges from exchange green-buy/red-sell convention.
A grid order's side is primarily geometry: buys rest below market and extend
left; sells rest above market and extend right. The permanent legend teaches
that mapping and bar length. Position already provides a non-colour encoding,
so no extra per-rung cue is added.

Alarm verdicts use a flat high-contrast surface and a square, static mark.
Out-of-range markers and stale indicators are also static. They are simpler
than healthy chrome and never add animation. The only animation retained is
the existing successful-poll heartbeat, and reduced-motion removes it.

## Responsive composition

There is one source order, designed to be useful as a phone document:

```text
masthead → ladder → figures → candidates → sizing → report → fills/log → controls → notice
```

Narrow and short viewports scroll as one page. Stream rows do not create nested
scroll regions. Rows and ladder columns have explicit shrinking/wrapping or
ellipsis policies for large values.

Overview answers one question — is the bot fine — so it holds only what is
watched: the rail, today's result, and the two live streams. Everything an
operator ACTS with (controls, candidates, sizing, the ledger report) moved to
Config, beside the settings those actions change. The halt button and the phase
note stay outside both, reachable from every route.

Every card on every tab shares one header: an eyebrow naming where the value
comes from, a sentence-case title, and a hairline rule. That treatment was once
scoped to the Overview panel alone, which is why the other tabs looked
unfinished the moment a card moved between them.

At 64rem wide and 42rem tall, CSS Grid places whole source sections into named
areas:

```text
Overview — the live view, and nothing to operate
┌──────────────── masthead ────────────────┐
│ ladder                         result    │
│ ladder                         fills     │
│ ladder                         log       │
└──────────────────────────────────────────┘

Config — the working surface, where acting and settings sit together
┌──────────────── settings ────────────────┐
│ refused                  read-only       │
├──────────────── controls ────────────────┤
│ candidates       sizing          report  │
└──────────────────────────────────────────┘
```

### Overview rank

The Overview composition follows operational rank: price and verdict, the
grid, today's result, live streams, controls, then occasional tools. The grid
spans the full left column because the rail is the bot's defining instrument:
its live marker and hard bounds must read as one continuous price position,
not as a first card among unrelated summaries. Candidates, Sizing, and Report
form a three-up band below the controls rule so their useful but occasional
work stays visually secondary.

The height condition is intentional: a short or 200%-zoomed viewport keeps the
linear composition instead of compressing panes. The desktop layout changes
placement, not information architecture. CSS cannot create a genuinely
different reading order without duplicated DOM or layout JavaScript; neither
is used. Keyboard and screen-reader traversal therefore retain the single
mobile-first source order on every viewport.

## Decision data (Section 23)

Three cards join the Overview below the streams: Equity, Price and grid, and
Days. Every value on them is a measured result from a persisted snapshot the
heartbeat built; nothing is annualized, projected, or computed on request.
The Result card's headline is Total PnL (realized + unrealized) — the
industry's "grid profit" is a component beneath it, never the headline.

Charts are inline SVG built with `createElementNS`, `viewBox` 320×120 and
`preserveAspectRatio: none`, so they scale with the card and the strokes
stay crisp via `vector-effect: non-scaling-stroke`. Equity is `--ok`, the
buy-and-hold benchmark is a dashed `--text-faint` line, the zero line is a
dashed `--line`, and a day with no mark is a dashed `--alarm` vertical: a
break, never an interpolation. Price is `--live` over `--slab-hi` shading
for the configured range with `--line-soft` rules at every grid level. Each
chart has `role="img"` and is described by a sentence beneath it that
carries the same facts in words.

Sharpe and Sortino print with their `n` or with the server's refusal text,
and the disclaimer sits in the same card, always. A loss-budget reading at
or above 60% turns `--sell` (18.3's de-risking threshold), which clears 6.8:1
on `--slab`.
