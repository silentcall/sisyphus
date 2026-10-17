// Telegram alerts (BUILD_SPEC.md Section 4): outbound-only notifications.
// A failing alert must NEVER crash or stall the engine — send() never throws,
// and the bot token never appears in any error message or event.

export interface AlertsOptions {
  enabled: boolean;
  botToken: string | null;
  chatId: string | null;
  fetchFn?: typeof fetch;
  onEvent?: (message: string) => void;
  requestTimeoutMs?: number;
  /**
   * Backoff before re-sending a failed alert. Alerts most often fail during
   * the same network outage they report — without retries the halt message
   * dies with the connection. Retries apply to network errors, 429 and 5xx;
   * other 4xx (bad token/chat) are permanent and never retried.
   */
  retryDelaysMs?: readonly number[];
  sleepFn?: (ms: number) => Promise<void>;
}

export class TelegramAlerts {
  readonly #enabled: boolean;
  readonly #botToken: string | null;
  readonly #chatId: string | null;
  readonly #fetchFn: typeof fetch;
  readonly #onEvent: (message: string) => void;
  readonly #timeoutMs: number;
  readonly #retryDelaysMs: readonly number[];
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(opts: AlertsOptions) {
    this.#enabled = opts.enabled && !!opts.botToken && !!opts.chatId;
    this.#botToken = opts.botToken;
    this.#chatId = opts.chatId;
    this.#fetchFn = opts.fetchFn ?? fetch;
    this.#onEvent = opts.onEvent ?? (() => {});
    this.#timeoutMs = opts.requestTimeoutMs ?? 10_000;
    this.#retryDelaysMs = opts.retryDelaysMs ?? [];
    this.#sleep = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Fire-and-forget from the engine's perspective: resolves true/false, never rejects. */
  async send(text: string): Promise<boolean> {
    return (await this.sendChecked(text)) === "delivered";
  }

  /**
   * Like send(), but says WHY it failed. "permanent" is a 4xx other than 429: a
   * wrong token or chat, which no amount of waiting fixes. "transient" is a
   * network error, 429 or 5xx that outlasted the retries: Telegram, or the
   * route to it, is down, which says nothing about the credentials.
   */
  async sendChecked(text: string): Promise<"delivered" | "permanent" | "transient" | "disabled"> {
    if (!this.#enabled) return "disabled";
    const attempts = 1 + this.#retryDelaysMs.length;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await this.#sleep(this.#retryDelaysMs[attempt - 2]!);
      try {
        const res = await this.#fetchFn(`https://api.telegram.org/bot${this.#botToken}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: this.#chatId, text }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        if (res.ok) {
          if (attempt > 1) this.#onEvent(`telegram alert delivered on attempt ${attempt}`);
          return "delivered";
        }
        // Never include the URL (it contains the token) in events.
        this.#onEvent(`telegram alert failed: HTTP ${res.status}`);
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable) return "permanent"; // bad token/chat is permanent — don't hammer
      } catch (e) {
        this.#onEvent(`telegram alert failed: ${(e as Error).name}`);
      }
    }
    return "transient";
  }
}
