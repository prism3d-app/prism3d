import { type BrowserRuntime, ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { PRINT_UPLOADS, printUploadId } from "../../../../../../shared/web/src/print-uploads";
import { newId } from "../../screen/id";
import { LibraryReadError } from "../../screen/library";
import {
  type Attempt,
  type Change,
  type ChangeFailure,
  changeUpload,
  newAttempt,
  type PrintUploads,
  sendUpload,
  unconfirmedChange,
  uploadsResource,
} from "./api";
import { failure, missing, type Send, uploadRows } from "./list";
import { UploadNavigation } from "./navigation";
import { confirmation, uploadBanner, uploadDetails } from "./views";
import "./print-uploads.css";

class ProjectsPrintUploads extends LitElement {
  static override properties = {
    runtime: { attribute: false },
  };
  declare runtime: BrowserRuntime | undefined;

  readonly #list = new ResourceController<PrintUploads>(this);
  readonly #navigation = new UploadNavigation(this);
  readonly #visit = newId();
  #runtime: BrowserRuntime | undefined;
  #session: Session | null | undefined;
  #answer: PrintUploads | undefined;
  #check = 0;
  #hidden = false;
  #scope: string | undefined;
  #send: Send | undefined;
  #asking = false;
  #working = false;
  #error: ChangeFailure | undefined;
  #recovered = false;
  #focus = false;
  #path: string | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    const view = this.ownerDocument.defaultView;
    this.#hidden = this.ownerDocument.hidden;
    this.ownerDocument.addEventListener("visibilitychange", this.#verify);
    view?.addEventListener("focus", this.#verify);
    view?.addEventListener("pagehide", this.#conceal);
    view?.addEventListener("pageshow", this.#restorePage);
  }

  override disconnectedCallback() {
    const view = this.ownerDocument.defaultView;
    this.ownerDocument.removeEventListener("visibilitychange", this.#verify);
    view?.removeEventListener("focus", this.#verify);
    view?.removeEventListener("pagehide", this.#conceal);
    view?.removeEventListener("pageshow", this.#restorePage);
    super.disconnectedCallback();
  }

  protected override willUpdate() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    if (this.#runtime !== runtime) this.#bind(runtime);
    if (this.#session !== runtime.session) {
      this.#session = runtime.session;
      this.#answer = undefined;
      this.#send = undefined;
      this.#scope = undefined;
      this.#navigation.forget();
    }
    if (this.#path !== this.#navigation.path) {
      this.#path = this.#navigation.path;
      this.#asking = false;
      this.#error = undefined;
      this.#recovered = false;
      this.#focus = this.#navigation.arrived;
    }
    this.#accept();
  }

  #accept() {
    const value = this.#list.value;
    if (value?.status !== "ready") return;
    const { scope } = value.data;
    if (this.#send && this.#send.attempt.scope !== scope) this.#send = undefined;
    if (this.#scope !== undefined && this.#scope !== scope) this.#navigation.forget();
    this.#scope = scope;
    this.#answer = value.data;
  }

  protected override updated() {
    if (!this.#focus || this.#hidden || this.#list.value?.status !== "ready") return;
    this.#focus = false;
    const point = this.#navigation.point;
    if (!point || !this.#navigation.restore(point))
      this.querySelector<HTMLElement>(".projects-print-uploads-title")?.focus();
  }

  #bind(runtime: BrowserRuntime) {
    this.#runtime = runtime;
    this.#list.use(runtime, uploadsResource(this.#visit, this.#check));
  }

  #recheck() {
    if (!this.#runtime || !this.isConnected) return;
    this.#check += 1;
    this.#bind(this.#runtime);
    this.requestUpdate();
  }

  #conceal = () => {
    this.#hidden = true;
    this.requestUpdate();
  };

  #verify = () => {
    if (this.ownerDocument.hidden) this.#conceal();
    else {
      this.#hidden = false;
      this.#recheck();
    }
  };

  #restorePage = (event: PageTransitionEvent) => {
    if (event.persisted) this.#verify();
  };

  #ask = (open: boolean) => {
    this.#asking = open;
    this.#focus = true;
    this.requestUpdate();
  };

  async #sendFile(attempt: Attempt) {
    const runtime = this.#runtime;
    if (!runtime || this.#send?.pending) return;
    const sending = { attempt, pending: true };
    this.#send = sending;
    this.requestUpdate();
    const result = await runtime.mutate(sendUpload, attempt).catch((error: Error) => ({ error }));
    if (this.#send !== sending || this.#session !== runtime.session) return;
    this.#send = { attempt, pending: false, ...result };
    this.#recheck();
  }

  async #change(id: string, change: Change) {
    const runtime = this.#runtime;
    if (!runtime || this.#working) return;
    this.#working = true;
    this.#error = undefined;
    const scope = this.#scope;
    this.requestUpdate();
    const result = await runtime
      .mutate(changeUpload, { id, change })
      .catch((error: Error) => ({ error: unconfirmedChange(error.message) }));
    this.#working = false;
    if (this.#session === runtime.session && this.#scope === scope) {
      this.#finishChange(id, change, result.error);
    }
    this.#recheck();
  }

  #finishChange(id: string, change: Change, error?: ChangeFailure) {
    if (id !== printUploadId(this.#navigation.path)) return;
    if (this.#asking) this.#ask(false);
    this.#error = error;
    this.#recovered = !error && "discarded" in change && !change.discarded;
  }

  #pick = (event: Event) => {
    if (!(event.target instanceof HTMLInputElement)) return;
    const file = event.target.files?.[0];
    const scope = this.#scope;
    if (file && scope !== undefined) void this.#sendFile(newAttempt(file, scope));
    event.target.value = "";
  };

  protected override render() {
    const view = this.#list.value;
    const { path } = this.#navigation;
    const page = this.ownerDocument;
    if (view?.status === "not-installed") return uploadBanner("Projects is not installed.");
    if (view?.status === "signed-out") return failure(true, this.#retry, path, page);
    if (view?.status === "failed")
      return failure(view.error instanceof LibraryReadError && view.error.status === 401, this.#retry, path, page);
    return html`<div class="uploads-content" ?hidden=${this.#hidden || view?.status !== "ready"}>
      ${this.#answer ? this.#screen(this.#answer) : nothing}
    </div>${view?.status === "ready" ? nothing : html`<p role="status">Loading print uploads…</p>`}`;
  }

  #retry = () => this.#list.retry();

  #screen({ uploads }: PrintUploads) {
    const { path } = this.#navigation;
    const page = this.ownerDocument;
    if (path === PRINT_UPLOADS) {
      const picker = {
        select: this.#pick,
        choose: () => this.querySelector<HTMLInputElement>("input[type=file]")?.click(),
        retry: () => {
          if (this.#send) void this.#sendFile(this.#send.attempt);
        },
      };
      return uploadRows(uploads, this.#send, picker, page);
    }
    const upload = uploads.find(({ id }) => id === printUploadId(path));
    if (!upload) return missing(page);
    const actions = {
      busy: this.#working,
      change: (change: Change) => void this.#change(upload.id, change),
      ask: this.#ask,
    };
    return this.#asking && upload.state === "unused"
      ? confirmation(upload, actions, page)
      : uploadDetails(upload, actions, this.#error, this.#recovered, page);
  }
}

export { ProjectsPrintUploads as element };
