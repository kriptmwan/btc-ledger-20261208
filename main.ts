// BTC Ledger bot — "Slow EMA trend, equal thirds, flip-only exits".
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Per asset (ETH, SOL, RAY), an exponential moving average trend filter on
//     closes: fast with smoothing factor 1/8, slow with 1/32 (the update is
//     ema = ((N-1)*ema + price)/N, i.e. alpha 1/N — a plain N-period smoother,
//     not the textbook 2/(N+1) EMA), with a 1.0% deadband: UPTREND when fast >
//     slow by more than the deadband, DOWNTREND when fast < slow by more than it.
//     No signal inside the band.
//   - Entries: when flat in an asset and it is in UPTREND, buy 33% of total holdings.
//     At most one position per asset, three positions at most, ~fully invested when all
//     three trend up. No new entries in the final 12 steps (3 h): a late buy pays fees
//     with no time to profit, and a last-step order never fills. UPTREND must hold both
//     at the step's start (a per-step uptrend set, so the SIGNAL is one per step for
//     all three assets) and on the asset's own current line. Sizing still uses the
//     latest closes as they arrive within a step — exactly as the engine computes
//     equity at decision time, so the mirror stays exact.
//   - Exits: sell 100% (the whole position) when the asset flips to DOWNTREND. No hard
//     stop, no trailing stop: backtests showed stops fire on chop noise and cost more
//     than they save; the flip exit plus the deadband is the whole risk control.
//   - Re-entry cooldown: after any exit, wait 4 steps before re-entering.
//   - All prices as BigInt, EMAs in fixed point (scaled by 1,000,000), comparisons by
//     cross-multiplication. No floats, no randomness, no clock, no environment reads:
//     the bot is a pure function of the candle lines it has seen, so its two runs
//     agree byte for byte.
//
// The bot mirrors the engine's books (same arithmetic: per-asset floor division
// for values, fee 9970/10000, fills at the next candle's open) so it never
// over-commits:
//   - Cash is reserved when a buy is DECIDED (not when it fills); a buy that would
//     spend more than free cash is never sent (the engine would reject it for
//     insufficient funds, and the bot cannot tell that rejection from a fill, so
//     the guard is what keeps the mirror exact).
//   - A pending order is keyed by (asset, decision timestamp). It fills at the open of
//     the asset's NEXT line (t == decided_t + 15 min); if the asset's next line comes
//     later, the order was rejected (no candle) and the reservation is released.
//   - Equity E (total holdings) is cash plus positions at latest closes, exactly as
//     the engine computes it; a buy's spend is floor(E * pct / 100).
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, one JSON
// decision per line on stdout, in lockstep; stdin closes after the last line, then exit.
// A line that cannot be read is answered with a hold, so the bot stays in lockstep
// whatever comes. Laid out like the house baselines: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable TypeScript.

const STEP_MS = 15 * 60_000;
const TOTAL_STEPS = 288; // the rules fix both windows at 288 fifteen-minute steps
const SCALE = 1_000_000n; // fixed-point scale (ppm) for EMA values
const FAST_N = 8; // smoothing factor 1/8 (fast)
const SLOW_N = 32; // smoothing factor 1/32 (slow)
const DEADBAND_PPM = 10_000n; // 1.0%: trend must clear this to count
const BUY_PCT = 33; // one third of total holdings per asset
const COOLDOWN = 4; // candles to wait after an exit before re-entering the asset
const BLACKOUT = 12; // final steps with no new entries
const HOLD = '{"action":"hold"}\n';

/** One asset's state. */
interface AssetState {
  emaF: bigint | null;
  emaS: bigint | null;
  n: number;
  qty: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  lastExitStep: number;
}

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
const state = new Map<string, AssetState>(
  ASSETS.map((a) => [a, { emaF: null, emaS: null, n: 0, qty: 0n, pending: null, lastExitStep: -1000000000 }]),
);
const latest = new Map<string, bigint>();
let cash = 1_000_000_000_000n; // 1 BTC in pBTC; only moves at fills
let reservedBuy = 0n; // cash committed in pending buys (not yet spent)

/** Total holdings E: cash plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = cash;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.qty > 0n) e += (s.qty * latest.get(a)!) / 1_000_000_000_000n;
  }
  return e;
}

const isUp = (s: AssetState): boolean =>
  s.emaF !== null && s.emaF * SCALE > s.emaS! * (SCALE + DEADBAND_PPM);
const isDown = (s: AssetState): boolean =>
  s.emaF !== null && s.emaF * SCALE < s.emaS! * (SCALE - DEADBAND_PPM);

/**
 * The uptrend set at the start of the current step, recomputed once per step from
 * the EMAs as of the end of the previous step. Entry requires the asset to be in
 * this set AND in uptrend on its own current line: the signal is one per-step set,
 * so the first line does not decide on fresher data than the later lines.
 */
let stepUp = new Set<string>();
function recomputeStepUp(): void {
  stepUp = new Set<string>();
  for (const a of ASSETS) {
    if (isUp(state.get(a)!)) stepUp.add(a);
  }
}

/**
 * The decision for one candle line, already parsed by the main loop (it needs the
 * timestamp first). A line it cannot read (not JSON, a price that is not a positive
 * U64 decimal of at most 20 digits, an unknown asset, a non-positive timestamp) is
 * answered hold. Zero prices are rejected: a fill would divide by the open.
 */
function decide(
  c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown } | null,
  step: number,
): string {
  if (c === null) return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as (typeof ASSETS)[number]) ||
    !Number.isSafeInteger(t) ||
    (t as number) <= 0 ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close) ||
    /^0+$/.test(open) ||
    /^0+$/.test(close)
  ) {
    return HOLD;
  }
  const s = state.get(asset as string)!;
  const tt = t as number;
  const o = BigInt(open as string);
  const k = BigInt(close as string);

  // 1) Settle this asset's pending order on this line: it filled at this line's open
  //    when this is the very next step, else it was rejected (no candle) and the
  //    reservation is released. The engine fills before the step's first line is sent.
  //    A line dated BEFORE the fill line (out of order) leaves the order pending:
  //    clearing it would drop a live order while keeping its cash reserved.
  if (s.pending !== null) {
    if (tt === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const spend = s.pending.amount;
        const q = ((spend * 9970n) / 10000n) * 1_000_000_000_000n / o;
        if (q > 0n) {
          cash -= spend;
          reservedBuy -= spend;
          s.qty += q;
        } else {
          reservedBuy -= spend; // zero_qty: rejected at the fill, no cash moves
        }
      } else {
        const q = s.pending.amount;
        const gross = (q * o) / 1_000_000_000_000n;
        cash += (gross * 9970n) / 10000n;
        s.qty -= q;
      }
      s.pending = null;
    } else if (tt > s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') reservedBuy -= s.pending.amount;
      s.pending = null;
    }
  }

  // 2) Update the EMAs with this close, and the latest close.
  latest.set(asset as string, k);
  const price = k * SCALE;
  if (s.emaF === null) {
    s.emaF = price;
    s.emaS = price;
  } else {
    s.emaF = ((BigInt(FAST_N - 1) * s.emaF) + price) / BigInt(FAST_N);
    s.emaS = ((BigInt(SLOW_N - 1) * s.emaS) + price) / BigInt(SLOW_N);
  }
  s.n += 1;

  // Warmup: the slow EMA needs its full window before any decision.
  if (s.n < SLOW_N) return HOLD;

  // 3) Exit: sell the whole position when the trend flips down.
  if (s.qty > 0n) {
    if (isDown(s)) {
      const q = s.qty;
      s.pending = { side: 'sell', amount: q, t: tt };
      s.lastExitStep = step;
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // 4) Entry: flat, in UPTREND both at the step's start and on this line, past
  //    the cooldown, before the blackout, with cash.
  if (step >= TOTAL_STEPS - BLACKOUT) return HOLD;
  if (step - s.lastExitStep <= COOLDOWN) return HOLD;
  if (!stepUp.has(asset as string) || !isUp(s)) return HOLD;
  const spend = (equity() * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n || spend > cash - reservedBuy) return HOLD;
  s.pending = { side: 'buy', amount: spend, t: tt };
  reservedBuy += spend;
  return `{"action":"buy","pct":${BUY_PCT}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside
 * its line (the replay never sends one), an empty line is a line, and a last line
 * with no newline is yielded too. Each is answered before the next is read on.
 * The step index counts distinct close timestamps, in arrival order.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

let lastT = -1;
let step = -1;
for await (const line of stdinLines()) {
  // Parse once: the loop needs the timestamp for the step boundary, decide needs
  // the whole candle. An unreadable line is still answered, with a hold, below.
  let parsed: { t?: unknown; asset?: unknown; open?: unknown; close?: unknown } | null = null;
  try {
    const p = JSON.parse(line);
    if (p !== null && typeof p === 'object') parsed = p;
  } catch {
    // unreadable line: still answered, with a hold, below
  }
  const t = parsed !== null && Number.isSafeInteger(parsed.t) ? (parsed.t as number) : -1;
  if (t > lastT) {
    lastT = t;
    step += 1;
    // Recompute the step's uptrend set BEFORE this line's EMA update, from the
    // EMAs as of the end of the previous step (see recomputeStepUp).
    recomputeStepUp();
  }
  // Wait for the pipe to take the answer before reading on: one line out per line
  // in, in lockstep.
  if (!process.stdout.write(decide(parsed, step))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
