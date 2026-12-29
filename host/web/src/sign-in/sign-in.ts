import { html, LitElement, nothing } from "lit";
import { atAnotherAddress, intro, problem } from "./card";
import { Ceremony } from "./ceremony";
import { readChoices } from "./choices";
import { elsewhere, joinError, noPasskeys, type SignInChoices, safeNext, shouldSkipSignIn, signInStart } from "./flow";
import { HostedSignIn } from "./hosted";
import { hostedMethods, hostedProvider, hostedStatus, rememberBrowser, rememberInput } from "./hosted-card";
import { addPasskey, joinWithPasskey, signInWithPasskey } from "./passkey";
import { type Product, signInProduct } from "./product";
import "./sign-in.css";

type Choices = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; data: SignInChoices };

class SignIn extends LitElement {
  static override properties = { product: { type: String } };

  declare product: Product | undefined;
  private next = "/";
  private queryError: string | null = null;
  private choices: Choices = { kind: "loading" };
  private read: AbortController | null = null;
  private readonly signIn = new Ceremony(this);
  private readonly join = new Ceremony(this);
  private readonly add = new Ceremony(this);
  private readonly hosted = new HostedSignIn(this);
  private hostedTrigger: HTMLElement | null = null;
  private lastHostedView: HostedSignIn["view"]["kind"] = "idle";

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    const params = new URLSearchParams(window.location.search);
    this.next = safeNext(params.get("next"));
    // Browsers can inherit the original fragment across a redirect. Never forward it.
    if (window.location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    this.queryError = params.get("error");
    this.choices = { kind: "loading" };
    this.requestUpdate();
    this.read = new AbortController();
    void this.load(this.read.signal, params.has("stay"));
    window.addEventListener("pagehide", this.clearPage);
  }

  override disconnectedCallback() {
    this.read?.abort();
    window.removeEventListener("pagehide", this.clearPage);
    super.disconnectedCallback();
  }

  private readonly clearPage = () => {
    this.hosted.reset();
    this.signIn.reset();
    this.join.reset();
    this.add.reset();
    for (const input of this.querySelectorAll<HTMLInputElement>("input[name='code'], input[name='name']")) {
      input.value = "";
    }
    const remember = rememberInput(this);
    if (remember) remember.checked = false;
    this.hostedTrigger = null;
  };

  protected override updated() {
    const stage = this.hosted.view.kind;
    if (stage === this.lastHostedView) return;
    this.lastHostedView = stage;
    if (stage === "review" || stage === "passkey") this.querySelector<HTMLElement>("[data-hosted-focus]")?.focus();
    if (stage === "notice") this.hostedTrigger?.focus();
  }

  private async load(signal: AbortSignal, stay: boolean) {
    const data = await readChoices(signal);
    if (signal.aborted) return;
    if (data && signInProduct(this.product) !== "workshop") delete data.hosted;
    const only = data?.providers[0];
    if (data && only && shouldSkipSignIn(data, this.queryError, stay)) {
      window.location.assign(signInStart(only.id, this.next));
      return;
    }
    this.choices = data ? { kind: "ready", data } : { kind: "failed" };
    this.requestUpdate();
  }

  protected override render() {
    const data = this.choices.kind === "ready" ? this.choices.data : null;
    const there = elsewhere(data?.address, window.location);
    const product = signInProduct(this.product);
    return html`
      <main class="gate-card">
        ${
          there
            ? atAnotherAddress(product, there)
            : html`
              ${intro(product, data?.setup ?? false, data?.passkeys ?? true, this.next)}
              ${problem(this.queryError)}
              ${
                this.choices.kind === "failed"
                  ? html`<p class="banner" role="alert" data-error="choices-unavailable">The ways to sign in could not be read.</p>`
                  : nothing
              }
              ${data?.hosted ? hostedStatus(this.hosted) : nothing}
              ${data ? this.renderChoices(data) : nothing}
            `
        }
      </main>
    `;
  }

  private renderChoices(choices: SignInChoices) {
    const { hosted, passkeys, providers, setup } = choices;
    const why = passkeys ? nothing : html`<p class="no-passkeys">${noPasskeys}</p>`;
    if (!passkeys && (setup || !hosted) && providers.length === 0) return why;
    // While setup is due, anyone signing in without a code would only be refused.
    if (setup) return html`${why}${this.joinForm(choices)}`;
    return html`
      ${why}
      ${hosted ? rememberBrowser(this.busy) : nothing}
      <div class="continues">
        ${
          passkeys
            ? html`
              ${problem(this.signIn.error)}
              <button type="button" class="continue primary" ?disabled=${this.busy} @click=${this.startPasskey}>
                Sign in with a passkey
              </button>
            `
            : nothing
        }
        ${hosted ? hostedMethods("Continue", this.busy, this.startHosted) : nothing}
        ${hosted && providers.length > 0 ? html`<p>The browser choice does not apply to workshop-configured providers.</p>` : nothing}
        ${providers.map(
          ({ id, name }) => html`
          <a class="continue" href=${this.busy ? nothing : signInStart(id, this.next)} @click=${this.guardDirectProvider}>
            Continue with ${hosted ? `${name} (workshop-configured)` : name}
          </a>
        `,
        )}
      </div>
      <details class="join" ?open=${joinError(this.queryError)}>
        <summary>Have an invite code?</summary>
        ${this.joinForm(choices)}
      </details>
      ${passkeys ? html`<details class="join"><summary>Adding a device?</summary>${this.addForm()}</details>` : nothing}
    `;
  }

  private startPasskey() {
    if (this.busy) return;
    const remember = rememberInput(this)?.checked;
    void this.signIn.run(this.next, (signal) => signInWithPasskey(undefined, signal, remember));
  }

  private get busy() {
    return this.hosted.busy || this.signIn.busy || this.join.busy || this.add.busy;
  }

  private guardDirectProvider(event: Event) {
    if (this.busy) event.preventDefault();
  }

  private startHosted(event: Event) {
    const button = event.currentTarget;
    const provider = hostedProvider(button);
    if (this.busy || !provider || !(button instanceof HTMLElement)) return;
    this.hostedTrigger = button;
    void this.hosted.start({ provider, remember: rememberInput(this)?.checked ?? false, next: this.next });
  }

  private joinForm({ setup, passkeys, providers, hosted }: SignInChoices) {
    const verb = setup ? "Set up" : "Join";
    return html`
      <form class="join-form" method="post" action="/login/join" autocomplete="off" @submit=${this.submitJoin}>
        ${problem(this.join.error)}
        <input type="hidden" name="next" .value=${this.next} />
        ${codeInput(setup ? "Setup code" : "Invite code")}
        <label>Your name <input name="name" required maxlength="60" autocomplete="off" /></label>
        <div class="continues">
          ${
            passkeys
              ? html`<button type="submit" class="continue primary" data-passkey ?disabled=${this.busy}>${verb} with a passkey</button>`
              : nothing
          }
          ${hosted && passkeys ? hostedMethods(verb, this.busy) : nothing}
          ${providers.map(
            ({ id, name }) =>
              html`<button type="submit" class="continue" name="provider" value=${id} ?disabled=${this.busy}>${verb} with ${hosted && passkeys ? `${name} (workshop-configured)` : name}</button>`,
          )}
        </div>
      </form>
    `;
  }

  private submitJoin(event: SubmitEvent) {
    const { currentTarget, submitter } = event;
    if (this.busy) {
      event.preventDefault();
      return;
    }
    if (!(currentTarget instanceof HTMLFormElement)) return;
    const provider = hostedProvider(submitter);
    if (!provider && !submitter?.hasAttribute("data-passkey")) return;
    event.preventDefault();
    const form = new FormData(currentTarget);
    const code = String(form.get("code") ?? "");
    const name = String(form.get("name") ?? "");
    if (provider && submitter) {
      this.hostedTrigger = submitter;
      const purpose = this.choices.kind === "ready" && this.choices.data.setup ? "setup" : "join";
      void this.hosted.start({ provider, remember: false, next: this.next, enrollment: { purpose, code, name } });
      return;
    }
    void this.join.run(this.next, (signal) => joinWithPasskey(code, name, undefined, signal));
  }

  private addForm() {
    return html`
      <form class="join-form" @submit=${this.submitAdd}>
        ${problem(this.add.error)}
        <p>
          Enter your Add a device code or your saved personal recovery code. Recovery replaces your old passkeys and signs
          out your other sessions.
        </p>
        ${codeInput("Device or recovery code")}
        <div class="continues">
          <button type="submit" class="continue primary" ?disabled=${this.busy}>Add a passkey</button>
        </div>
      </form>
    `;
  }

  private submitAdd(event: SubmitEvent) {
    event.preventDefault();
    if (this.busy || !(event.currentTarget instanceof HTMLFormElement)) return;
    const code = String(new FormData(event.currentTarget).get("code") ?? "");
    void this.add.run(this.next, (signal) => addPasskey(code, undefined, signal));
  }
}

function codeInput(label: "Setup code" | "Invite code" | "Device or recovery code") {
  return html`<label>${label} <input name="code" required autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX" /></label>`;
}

/** Only local sign-in documents place this tag, outside the authenticated frame. */
export function defineSignIn() {
  if (!customElements.get("prism3d-sign-in")) customElements.define("prism3d-sign-in", SignIn);
}
