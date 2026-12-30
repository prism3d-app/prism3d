import { html, nothing, type ReactiveControllerHost } from "lit";
import { problem } from "./card";
import { loginPath, safeNext } from "./flow";
import { createPasskey, passkeyCreationOptions, postJson } from "./passkey";
import { type Product, products } from "./product";

const SETUP_PATH = "/login/passkey/setup";
const SETUP_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

type Failure = "code" | "denied" | "unavailable" | "browser" | "address" | "held";
type State =
  | { kind: "checking" }
  | { kind: "making" }
  | { kind: "ready"; setup: string; publicKey: PublicKeyCredentialCreationOptions; error: "cancelled" | null }
  | { kind: "failed"; error: Failure };

export function canMakePasskey() {
  return (
    window.isSecureContext === true &&
    typeof window.PublicKeyCredential === "function" &&
    typeof navigator.credentials?.create === "function"
  );
}

/** A configured provider has returned to this document. Only the Host can confirm
 * that this tab's reference still matches the browser's HttpOnly proof. */
export class ProviderSetup {
  private state: State = { kind: "checking" };

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly signal: AbortSignal,
    private readonly next: string,
  ) {}

  start(params: URLSearchParams) {
    const ids = params.getAll("setup");
    const [id] = ids;
    if (ids.length !== 1 || !id || !SETUP_ID.test(id)) {
      this.show({ kind: "failed", error: "code" });
      return;
    }
    void this.check(id, null);
  }

  private async check(setup: string, error: "cancelled" | null) {
    this.show({ kind: "checking" });
    const reply = await postJson(`${SETUP_PATH}/options`, { setup }, this.signal);
    if (this.signal.aborted) return;
    const publicKey = reply.status === 200 ? passkeyCreationOptions(reply.body) : null;
    if (!publicKey) this.fail(reply.body["error"]);
    else this.show({ kind: "ready", setup, publicKey, error });
  }

  private async make() {
    if (this.signal.aborted || this.state.kind !== "ready") return;
    const { publicKey, setup } = this.state;
    this.show({ kind: "making" });
    const result = await createPasskey(publicKey, undefined, this.signal).catch(
      () => ({ kind: "refused", error: "browser" }) as const,
    );
    if (this.signal.aborted) return;
    if (result.kind === "refused") {
      // Recheck the proof before enabling retry, not between the next click and the prompt.
      if (result.error === "cancelled") await this.check(setup, result.error);
      else this.show({ kind: "failed", error: result.error });
      return;
    }
    const reply = await postJson(SETUP_PATH, { credential: result.credential }, this.signal);
    if (this.signal.aborted) return;
    if (reply.status === 204) window.location.assign(`${location.origin}${safeNext(this.next)}`);
    else this.fail(reply.body["error"]);
  }

  private fail(error: unknown) {
    this.show({ kind: "failed", error: error === "code" || error === "denied" ? error : "unavailable" });
  }

  private show(state: State) {
    this.state = state;
    this.host.requestUpdate();
  }

  render(product: Product) {
    const { name, installation } = products[product];
    const state = this.state;
    const restart = html`<a class="continue" href=${loginPath(this.next)}>Start over</a>`;
    if (state.kind === "checking" || state.kind === "failed") {
      return html`
        <p class="brand-name">${name}</p>
        <h1>Set up ${installation}</h1>
        ${state.kind === "checking" ? html`<p role="status">Checking setup…</p>` : html`${setupFailure(state.error)}${restart}`}
      `;
    }
    return html`
      <p class="brand-name">${name}</p>
      <h1>Add a passkey on this browser</h1>
      <p>
        Your account is confirmed. Before setup finishes, make a passkey here, on your own computer or phone.
        You’ll need it to change how you sign in, and it works when your account provider can’t be reached.
      </p>
      <div class="join-form">
        ${
          state.kind === "ready"
            ? html`
                ${problem(state.error)}
                <button type="button" class="continue primary" data-setup-focus @click=${() => void this.make()}>
                  Make a passkey
                </button>
                ${state.error ? restart : nothing}
              `
            : html`<p role="status">Adding your passkey…</p>`
        }
      </div>
    `;
  }
}

// A lost response or a competing setup doesn't tell us whether an Admin now exists.
function setupFailure(error: Failure) {
  if (error === "address" || error === "browser") return problem(error);
  const message =
    error === "code" || error === "held"
      ? "This setup is no longer available. Start over to check whether setup has already finished."
      : "Setup could not be confirmed. Start over to try again.";
  return html`<p class="banner" role="alert" data-error=${error}>${message}</p>`;
}
