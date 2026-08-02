import type { BinanceRest } from "./binanceRest.js";

export interface FeeRateSource {
  /** Synchronous cache lookup. A miss registers the asset for the next refresh. */
  rateFor(asset: string): number | undefined;
}

export interface FeeConverterOptions {
  rest: Pick<BinanceRest, "publicGet">;
  quoteAsset: string;
  intervalMs?: number;
}

/** Periodically refreshed third-asset/quote rate cache. Never performs I/O in rateFor(). */
export class FeeConverter implements FeeRateSource {
  readonly #rest: Pick<BinanceRest, "publicGet">;
  readonly #quoteAsset: string;
  readonly #intervalMs: number;
  readonly #assets = new Set<string>();
  readonly #rates = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;

  constructor(opts: FeeConverterOptions) {
    this.#rest = opts.rest;
    this.#quoteAsset = opts.quoteAsset;
    this.#intervalMs = opts.intervalMs ?? 60_000;
  }

  async start(initialAssets: readonly string[] = ["BNB"]): Promise<void> {
    await this.refresh(initialAssets);
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.refresh(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  get timerHasRef(): boolean {
    return this.#timer?.hasRef() ?? false;
  }

  rateFor(asset: string): number | undefined {
    this.#assets.add(asset);
    return this.#rates.get(asset);
  }

  async refresh(assets: readonly string[] = []): Promise<void> {
    for (const asset of assets) this.#assets.add(asset);
    for (const asset of [...this.#assets]) {
      try {
        const result = (await this.#rest.publicGet("/api/v3/ticker/price", {
          symbol: `${asset}${this.#quoteAsset}`,
        })) as { price?: unknown };
        const rate = Number(result.price);
        if (Number.isFinite(rate) && rate > 0) this.#rates.set(asset, rate);
      } catch {
        // Keep the last good rate. The fill path reports a cache miss once if
        // no rate has ever been obtained; a guessed conversion is worse.
      }
    }
  }
}
