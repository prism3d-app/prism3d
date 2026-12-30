const endpoint = "/api/session/browser";
const minute = 60_000;
const warnBefore = 2 * minute;

type SharedWindow = {
  readonly idle: number;
  readonly absolute: number;
  readonly limit: string;
};

export type BrowserWarning = {
  readonly minutes: number;
  readonly ending: "idle" | "limit";
  readonly renewing: boolean;
  readonly failed: boolean;
};

export type WarningActions = { readonly stay: () => void; readonly acknowledge: () => void };

function browserWindow(body: unknown, date: string | null, received: number): SharedWindow | "personal" | undefined {
  if (typeof body !== "object" || body === null || !("mode" in body)) return;
  if (body.mode === "personal") return "personal";
  if (body.mode !== "shared") return;
  if (!("absolute_deadline" in body) || typeof body.absolute_deadline !== "string") return;
  if (!("idle_deadline" in body) || typeof body.idle_deadline !== "string") return;
  const server = Date.parse(date ?? "");
  const idle = Date.parse(body.idle_deadline);
  const absolute = Date.parse(body.absolute_deadline);
  if (![server, idle, absolute].every(Number.isFinite) || idle > absolute) return;
  return { idle: received + idle - server, absolute: received + absolute - server, limit: body.absolute_deadline };
}

/** A local clock schedules notices, not authority. Every renewal or expiry check goes to the Host. */
export class BrowserSession {
  #window: SharedWindow | "personal" | undefined;
  #pending: { request: AbortController; method: "GET" | "POST" } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #acknowledged: string | undefined;
  #failed = false;
  readonly #actions: WarningActions = {
    stay: () => this.#stay(),
    acknowledge: () => {
      this.#acknowledged = this.#shared?.limit;
      this.#update();
    },
  };

  constructor(
    private readonly display: (warning: BrowserWarning | undefined, actions: WarningActions) => void,
    private readonly denied: () => void,
  ) {}

  get #shared() {
    return this.#window === "personal" ? undefined : this.#window;
  }

  elapsed() {
    const current = this.#shared;
    return current !== undefined && current.idle <= performance.now();
  }

  sync(force = false) {
    if (!this.#pending && (force || !this.#window || this.elapsed())) void this.#read("GET");
  }

  #stay() {
    const current = this.#shared;
    if (!current || this.elapsed() || current.idle === current.absolute || this.#pending?.method === "POST") return;
    this.#pending?.request.abort();
    void this.#read("POST");
  }

  reset() {
    this.#pending?.request.abort();
    this.#pending = undefined;
    this.#window = undefined;
    this.#acknowledged = undefined;
    this.#failed = false;
    this.#update();
  }

  async #read(method: "GET" | "POST") {
    const request = new AbortController();
    this.#pending = { request, method };
    if (method === "POST") {
      this.#failed = false;
      this.#update();
    }
    try {
      const response = await fetch(method === "POST" ? `${endpoint}/extend` : endpoint, {
        method,
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
        ...(method === "POST" ? { headers: { "X-Prism3D-Session-Action": "stay-signed-in" } } : {}),
      });
      const received = performance.now();
      const body: unknown = response.ok ? await response.json() : undefined;
      if (request.signal.aborted) return;
      if (response.status === 401) {
        this.denied();
        return;
      }
      this.#accept(browserWindow(body, response.headers.get("Date"), received), method);
    } catch {
      if (!request.signal.aborted && method === "POST") this.#failed = true;
    } finally {
      if (!request.signal.aborted) {
        this.#pending = undefined;
        this.#update();
      }
    }
  }

  #accept(next: SharedWindow | "personal" | undefined, method: "GET" | "POST") {
    if (next === undefined || (method === "POST" && next === "personal")) {
      if (method === "POST") this.#failed = true;
      return;
    }
    if (method === "POST" || next === "personal" || this.#shared?.limit !== next.limit) this.#failed = false;
    this.#window = next;
  }

  #update() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const current = this.#shared;
    if (!current) return this.display(undefined, this.#actions);
    const left = current.idle - performance.now();
    const limit = current.idle === current.absolute;
    const minutes = Math.ceil(left / minute);
    const warning = left > 0 && left <= warnBefore && !(limit && this.#acknowledged === current.limit);
    this.display(
      warning
        ? {
            minutes,
            ending: limit ? "limit" : "idle",
            renewing: this.#pending?.method === "POST",
            failed: this.#failed,
          }
        : undefined,
      this.#actions,
    );
    if (left <= 0) return; // The regular access check retries if the deadline request could not be verified.
    const delay = left > warnBefore ? left - warnBefore : left - (minutes - 1) * minute;
    this.#timer = setTimeout(
      () => {
        if (left > warnBefore || this.elapsed()) this.sync(true);
        this.#update();
      },
      Math.max(1, Math.ceil(delay)),
    );
  }
}
