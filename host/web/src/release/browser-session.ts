const endpoint = "/api/session/browser";
const minute = 60_000;
const warnBefore = 2 * minute;

type SharedWindow = {
  readonly idle: number;
  readonly absolute: number;
  readonly limit: number;
};

export type BrowserWarning = {
  readonly minutes: number;
  readonly ending: "idle" | "limit";
  readonly renewing: boolean;
  readonly failed: boolean;
};

export type WarningActions = { readonly stay: () => void; readonly acknowledge: () => void };

function timestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

function browserWindow(body: unknown, date: string | null, received: number): SharedWindow | "personal" | undefined {
  if (typeof body !== "object" || body === null) return;
  const { mode, absolute_deadline, idle_deadline } = body as Record<string, unknown>;
  if (mode === "personal") return "personal";
  if (mode !== "shared") return;
  const server = timestamp(date);
  const idle = timestamp(idle_deadline);
  const absolute = timestamp(absolute_deadline);
  if (![server, idle, absolute].every(Number.isFinite) || idle > absolute) return;
  return { idle: received + idle - server, absolute: received + absolute - server, limit: absolute };
}

type Method = "GET" | "POST";

async function readTiming(method: Method, signal: AbortSignal) {
  try {
    const response = await fetch(method === "POST" ? `${endpoint}/extend` : endpoint, {
      method,
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
      ...(method === "POST" ? { headers: { "X-Prism3D-Session-Action": "stay-signed-in" } } : {}),
    });
    if (response.status === 401) return "denied" as const;
    if (!response.ok) return;
    const received = performance.now();
    return browserWindow(await response.json(), response.headers.get("Date"), received);
  } catch {
    // An outage or invalid timing response never establishes or extends a session.
    return undefined;
  }
}

/** A local clock schedules notices, not authority. Every renewal or expiry check goes to the Host. */
export class BrowserSession {
  #window: SharedWindow | "personal" | undefined;
  #pending: { request: AbortController; method: Method } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #acknowledged: number | undefined;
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

  async #read(method: Method) {
    const request = new AbortController();
    this.#pending = { request, method };
    if (method === "POST") {
      this.#failed = false;
      this.#update();
    }
    const next = await readTiming(method, request.signal);
    if (request.signal.aborted) return;
    this.#pending = undefined;
    if (next === "denied") return this.denied();
    this.#accept(next, method);
    this.#update();
  }

  #accept(next: SharedWindow | "personal" | undefined, method: Method) {
    if (next === undefined || (method === "POST" && next === "personal")) {
      if (method === "POST") this.#failed = true;
      return;
    }
    if (method === "POST" || next === "personal" || this.#shared?.limit !== next.limit) this.#failed = false;
    this.#window = next;
  }

  #warning(current: SharedWindow, left: number): BrowserWarning | undefined {
    if (left <= 0 || left > warnBefore) return;
    const limit = current.idle === current.absolute;
    if (limit && this.#acknowledged === current.limit) return;
    return {
      minutes: Math.ceil(left / minute),
      ending: limit ? "limit" : "idle",
      renewing: this.#pending?.method === "POST",
      failed: this.#failed,
    };
  }

  #update() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const current = this.#shared;
    if (!current) return this.display(undefined, this.#actions);
    const left = current.idle - performance.now();
    this.display(this.#warning(current, left), this.#actions);
    if (left <= 0) return; // The regular access check retries if the deadline request could not be verified.
    const next = left > warnBefore ? warnBefore : (Math.ceil(left / minute) - 1) * minute;
    this.#timer = setTimeout(
      () => {
        if (left > warnBefore || this.elapsed()) this.sync(true);
        this.#update();
      },
      Math.max(1, Math.ceil(left - next)),
    );
  }
}
