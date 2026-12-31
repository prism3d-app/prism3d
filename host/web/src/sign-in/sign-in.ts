import { html, LitElement, nothing } from "lit";
import { addForm, atAnotherAddress, intro, sessionNotice, setupUnavailable } from "./card";
import { Ceremony } from "./ceremony";
import { readChoices } from "./choices";
import { elsewhere, joinError, noPasskeys, type SignInChoices, safeNext, shouldSkipSignIn, signInStart } from "./flow";
import { HostedSignIn } from "./hosted";
import { hostedProvider, hostedStatus } from "./hosted-card";
import { Invite } from "./invite";
import { joinForm, localJoin } from "./join-form";
import { BrowserPairing } from "./pairing";
import { pairingCard, pairingTrigger } from "./pairing-card";
import { addPasskey, joinWithPasskey, signInWithPasskey } from "./passkey";
import { type Product, signInProduct } from "./product";
import { canMakePasskey, ProviderSetup } from "./provider-setup";
import { hasChoices, rememberInput, returningMethods } from "./returning-card";
import "./sign-in.css";

type Choices =
  | { kind: "loading" | "failed" | "unsupported" }
  | { kind: "address"; there: string }
  | { kind: "provider"; setup: ProviderSetup }
  | { kind: "invite"; invite: Invite }
  | { kind: "ready"; data: SignInChoices };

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
  private readonly pairing = new BrowserPairing(this);
  private hostedTrigger: HTMLElement | null = null;
  private lastHostedView: HostedSignIn["view"]["kind"] = "idle";

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.open();
    window.addEventListener("pagehide", this.clearPage);
    window.addEventListener("pageshow", this.restore);
    window.addEventListener("hashchange", this.newInvite);
  }

  private readonly newInvite = () => {
    if (location.pathname === "/login/invite" && location.hash) this.open();
  };

  private readonly restore = (event: PageTransitionEvent) => {
    if (event.persisted) this.open();
  };

  private open() {
    this.clearPage();
    this.read = new AbortController();
    if (location.pathname === "/login/invite") {
      this.next = "/";
      this.choices = { kind: "invite", invite: new Invite(this, this.read.signal, signInProduct(this.product)) };
      return;
    }
    const params = new URLSearchParams(window.location.search);
    this.next = safeNext(params.get("next"));
    // Browsers can inherit the original fragment across a redirect. Never forward it.
    if (window.location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    this.queryError = params.get("error");
    void this.load(this.read.signal, params);
  }

  override disconnectedCallback() {
    this.clearPage();
    window.removeEventListener("pagehide", this.clearPage);
    window.removeEventListener("pageshow", this.restore);
    window.removeEventListener("hashchange", this.newInvite);
    super.disconnectedCallback();
  }

  private readonly clearPage = () => {
    this.read?.abort();
    this.choices = { kind: "loading" };
    this.hosted.reset();
    this.signIn.reset();
    this.join.reset();
    this.add.reset();
    this.pairing.reset();
    for (const input of this.querySelectorAll<HTMLInputElement>("input[name='code'], input[name='name']")) {
      input.value = "";
    }
    const remember = rememberInput(this);
    if (remember) remember.checked = false;
    this.hostedTrigger = null;
    this.requestUpdate();
  };

  protected override updated() {
    if (this.choices.kind === "provider") this.querySelector<HTMLElement>("[data-setup-focus]")?.focus();
    const stage = this.hosted.view.kind;
    if (stage === this.lastHostedView) return;
    this.lastHostedView = stage;
    if (stage === "review" || stage === "passkey") this.querySelector<HTMLElement>("[data-hosted-focus]")?.focus();
    if (stage === "notice") this.hostedTrigger?.focus();
  }

  private async load(signal: AbortSignal, params: URLSearchParams) {
    const data = await readChoices(signal);
    if (signal.aborted) return;
    if (data && signInProduct(this.product) !== "workshop") delete data.hosted;
    const only = data?.providers[0];
    if (data && only && shouldSkipSignIn(data, this.queryError, params.has("stay"))) {
      window.location.assign(signInStart(only.id, this.next));
      return;
    }
    this.choices = data ? this.forBrowser(data, signal, params) : { kind: "failed" };
    this.requestUpdate();
  }

  private forBrowser(data: SignInChoices, signal: AbortSignal, params: URLSearchParams): Choices {
    const there = elsewhere(data.address, window.location);
    if (there) return { kind: "address", there };
    if (!data.setup) return { kind: "ready", data };
    if (!data.passkeys || !canMakePasskey()) return { kind: "unsupported" };
    if (!params.has("setup")) return { kind: "ready", data };
    const setup = new ProviderSetup(this, signal, this.next);
    setup.start(params);
    return { kind: "provider", setup };
  }

  protected override render() {
    return html`<main class="gate-card">${this.card(signInProduct(this.product))}</main>`;
  }

  private card(product: Product) {
    const choices = this.choices;
    if (choices.kind === "invite")
      return choices.invite.render((data) => html`${hostedStatus(this.hosted)}${this.joinForm(data)}`);
    if (choices.kind === "address") return atAnotherAddress(product, choices.there);
    if (choices.kind === "unsupported") return setupUnavailable(product);
    if (choices.kind === "provider") return choices.setup.render(product);
    const data = choices.kind === "ready" ? choices.data : null;
    const pairing = data && pairingCard(this.pairing, this.next, canMakePasskey());
    if (pairing) return pairing;
    return html`
      ${intro(product, data, this.next)}
      ${sessionNotice(data, this.queryError)}
      ${
        choices.kind === "failed"
          ? html`<p class="banner" role="alert" data-error="choices-unavailable">The ways to sign in could not be read.</p>`
          : nothing
      }
      ${data?.hosted ? hostedStatus(this.hosted) : nothing}
      ${data ? this.renderChoices(data) : nothing}
    `;
  }

  private renderChoices(choices: SignInChoices) {
    if (choices.setup) return this.joinForm(choices);
    const { passkeys } = choices;
    const why = passkeys ? nothing : html`<p class="no-passkeys">${noPasskeys}</p>`;
    if (!hasChoices(choices)) return why;
    return html`
      ${why}
      ${returningMethods(choices, {
        next: this.next,
        busy: this.busy,
        error: this.signIn.error,
        passkey: this.startPasskey,
        hosted: this.startHosted,
        direct: (event) => this.busy && event.preventDefault(),
      })}
      ${passkeys ? pairingTrigger(this.pairing, this.busy) : nothing}
      <details class="join" ?open=${joinError(this.queryError)}>
        <summary>Have an invite code?</summary>
        ${this.joinForm(choices)}
      </details>
      ${passkeys ? html`<details class="join"><summary>Adding a device?</summary>${addForm(this.add.error, this.busy, this.submitAdd)}</details>` : nothing}
    `;
  }

  private startPasskey() {
    if (this.busy) return;
    const remember = rememberInput(this)?.checked ?? false;
    void this.signIn.run(this.next, (signal) => signInWithPasskey(undefined, signal, remember));
  }

  private get busy() {
    return this.hosted.busy || this.signIn.busy || this.join.busy || this.add.busy;
  }

  private startHosted(event: Event) {
    const button = event.currentTarget;
    const provider = hostedProvider(button);
    if (this.busy || !provider || !(button instanceof HTMLElement)) return;
    this.hostedTrigger = button;
    void this.hosted.start({ provider, remember: rememberInput(this)?.checked ?? false, next: this.next });
  }

  private joinForm(choices: SignInChoices) {
    const visit = this.choices;
    const invite = visit.kind === "invite" ? visit.invite : null;
    return joinForm(choices, {
      next: this.next,
      busy: this.busy,
      error: this.join.error,
      invite,
      submit: (event) => {
        if (this.busy || this.choices !== visit || (invite && !invite.joinCode)) event.preventDefault();
        else this.submitJoin(event, choices.setup ? "setup" : "join", invite);
      },
    });
  }

  private submitJoin(event: SubmitEvent, purpose: "setup" | "join", invite: Invite | null) {
    const input = localJoin(event, invite);
    if (!input) return;
    const { provider, code, name } = input;
    if (provider) {
      this.hostedTrigger = event.submitter;
      void this.hosted.start({ provider, remember: false, next: this.next, enrollment: { purpose, code, name } });
      return;
    }
    void this.enroll(code, name, invite);
  }

  private async enroll(code: string, name: string, invite: Invite | null) {
    const error = await this.join.run(this.next, (signal) => joinWithPasskey(code, name, undefined, signal));
    if (invite && (error === "signed_in" || error === "code")) {
      this.join.reset();
      await invite.check();
    }
  }

  private submitAdd(event: SubmitEvent) {
    event.preventDefault();
    if (this.busy || !(event.currentTarget instanceof HTMLFormElement)) return;
    const code = String(new FormData(event.currentTarget).get("code") ?? "");
    void this.add.run(this.next, (signal) => addPasskey(code, undefined, signal));
  }
}

/** Only local sign-in documents place this tag, outside the authenticated frame. */
export function defineSignIn() {
  if (!customElements.get("prism3d-sign-in")) customElements.define("prism3d-sign-in", SignIn);
}
