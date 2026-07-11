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
}

export class TelegramAlerts {
  readonly #enabled: boolean;
  readonly #botToken: string | null;
  readonly #chatId: string | null;
  readonly #fetchFn: typeof fetch;
  readonly #onEvent: (message: string) => void;
  readonly #timeoutMs: number;

  constructor(opts: AlertsOptions) {
    this.#enabled = opts.enabled && !!opts.botToken && !!opts.chatId;
    this.#botToken = opts.botToken;
    this.#chatId = opts.chatId;
    this.#fetchFn = opts.fetchFn ?? fetch;
    this.#onEvent = opts.onEvent ?? (() => {});
    this.#timeoutMs = opts.requestTimeoutMs ?? 10_000;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Fire-and-forget from the engine's perspective: resolves true/false, never rejects. */
  async send(text: string): Promise<boolean> {
    if (!this.#enabled) return false;
    try {
      const res = await this.#fetchFn(`https://api.telegram.org/bot${this.#botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: this.#chatId, text }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) {
        // Never include the URL (it contains the token) in events.
        this.#onEvent(`telegram alert failed: HTTP ${res.status}`);
        return false;
      }
      return true;
    } catch (e) {
      this.#onEvent(`telegram alert failed: ${(e as Error).name}`);
      return false;
    }
  }
}
