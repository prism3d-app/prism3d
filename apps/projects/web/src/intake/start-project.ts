import type { BrowserRuntime, Mutation } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveControllerHost } from "lit";
import { newId } from "../screen/id";
import { errorMessage, libraryResource } from "../screen/library";
import type { Bookmark } from "../screen/navigation";
import { projectsOwner } from "../screen/owner";
import { importScopeHeader } from "../screen/upload";
import { webUrl } from "../screen/web-url";
import { object } from "./receipt";
import { LocationChoice } from "./review-resources";
import { alert, button, field, intakeClass } from "./ui";

export type StartMode = "idea" | "reference";
type Fields = { title: string; source_url: string; creator: string; license: string };
type Attempt = { scope: string; body: string; location: string };
type Outcome = { status: "saved"; project: string } | { status: "rejected" | "uncertain"; message: string };
type State =
  | { status: "editing"; problem?: string }
  | { status: "pending"; attempt: Attempt }
  | { status: "uncertain"; attempt: Attempt; problem: string };

const unconfirmed = "Could not confirm the save. Retry this same project to avoid creating a duplicate.";
const startTimeoutMs = 30_000;
const titleLimit = 160;

const start: Mutation<Attempt, Outcome> = {
  owner: projectsOwner,
  record: () => libraryResource().key,
  async write(attempt, context) {
    const response = await context.request("library/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Prism3D-Mutation": "1", [importScopeHeader]: attempt.scope },
      body: attempt.body,
      signal: AbortSignal.timeout(startTimeoutMs),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && object(body) && typeof body["project_id"] === "string" && body["project_id"]) {
      return { status: "saved", project: body["project_id"] };
    }
    return [400, 401, 403, 404, 409, 412, 413, 422].includes(response.status)
      ? {
          status: "rejected",
          message: errorMessage(object(body) && body["error"], "Check the project details and storage location."),
        }
      : { status: "uncertain", message: unconfirmed };
  },
  effects(outcome, _, cache) {
    if (outcome.status === "saved") cache.invalidate(libraryResource().key);
  },
};

type Options = {
  mode: StartMode;
  runtime: BrowserRuntime;
  scope: string | undefined;
  saved: (id: string) => void;
  cancel: () => void;
};

export class StartProject {
  private readonly location: LocationChoice;
  private fields: Fields = { title: "", source_url: "", creator: "", license: "" };
  private state: State = { status: "editing" };
  private scope: string | undefined;
  private withdrawn = false;

  constructor(private readonly host: ReactiveControllerHost) {
    this.location = new LocationChoice(host);
  }

  use(runtime?: BrowserRuntime, scope?: string) {
    if (runtime && scope) {
      this.scope ??= scope;
      if (this.scope !== scope) this.withdrawn = true;
    }
    this.location.use(runtime);
  }

  reset(bookmark?: Bookmark) {
    this.fields = {
      title: bookmark ? Array.from(bookmark.title).slice(0, titleLimit).join("") : "",
      source_url: bookmark?.url ?? "",
      creator: "",
      license: "",
    };
    this.location.reset();
    this.state = { status: "editing" };
    this.scope = undefined;
    this.withdrawn = false;
  }

  render(options: Options) {
    const { mode, scope, cancel } = options;
    if (this.withdrawn)
      return html`${alert("profile_changed", "Your profile changed. Start a new project to continue.")}
        ${button("Cancel", cancel, { secondary: true })}`;
    const state = this.state;
    const attempt = "attempt" in state ? state.attempt : undefined;
    const submit = (event: SubmitEvent) => {
      event.preventDefault();
      const request = this.prepare(mode, scope);
      if (request) void this.submit(options, request, state.status === "uncertain");
    };
    return html`<form class=${intakeClass("grid")} aria-label=${mode === "idea" ? "Write an idea" : "Save a link"}
      novalidate ?data-unsaved=${Object.values(this.fields).some(Boolean)} @submit=${submit}>
      <section class=${`card ${intakeClass("panel")}`}>
        ${this.draftFields(mode, !!attempt || !scope)}
        ${confirmation(state, this.canSave(mode, scope), cancel)}
        ${feedback(state)}
      </section>
      <aside class=${`card ${intakeClass("panel")}`}>
        <p class=${intakeClass("label")}>Details</p><h3>Saved in Library</h3>
        ${this.location.render(!!attempt || !scope, attempt?.location)}
        <p>Anyone signed in to this workspace can open this project. No file is uploaded and no address is fetched.</p>
      </aside>
    </form>`;
  }

  private draftFields(mode: StartMode, disabled: boolean) {
    const idea = mode === "idea";
    return html`<p class=${intakeClass("label")}>${idea ? "Idea only" : "Link only"}</p>
      ${this.text("Project title", "title", disabled, { max: titleLimit, required: idea, hint: idea ? undefined : "Optional. Defaults to the site name." })}
      ${idea ? nothing : this.referenceFields(disabled)}`;
  }

  private referenceFields(disabled: boolean) {
    const address = this.fields.source_url.trim();
    return html`${this.text("Web address", "source_url", disabled, {
      type: "url",
      required: true,
      invalid: !!address && !webUrl(address),
      hint: "Use an HTTP or HTTPS address without credentials.",
    })}
    ${this.text("Creator", "creator", disabled, { hint: "Optional. Only supplied credit is saved." })}
    ${this.text("License", "license", disabled, { hint: "Optional." })}`;
  }

  private text(label: string, name: keyof Fields, disabled: boolean, attributes: Parameters<typeof field>[3]) {
    return field(
      label,
      this.fields[name],
      (value) => {
        this.fields[name] = value;
        this.state = { status: "editing" };
        this.host.requestUpdate();
      },
      { max: 4096, ...attributes, disabled },
    );
  }

  private async submit({ runtime, saved }: Options, attempt: Attempt, replay: boolean) {
    const pending: State = { status: "pending", attempt };
    this.state = pending;
    this.host.requestUpdate();
    const session = runtime.session;
    const outcome = await runtime
      .mutate(start, attempt)
      .catch((): Outcome => ({ status: "uncertain", message: unconfirmed }));
    if (this.state !== pending || session !== runtime.session || this.withdrawn) return;
    if (outcome.status === "saved") {
      this.reset();
      saved(outcome.project);
      return;
    }
    this.state =
      outcome.status === "uncertain" || replay
        ? { status: "uncertain", attempt, problem: outcome.message }
        : { status: "editing", problem: outcome.message };
    this.host.requestUpdate();
  }

  private canSave(mode: StartMode, scope?: string) {
    const state = this.state;
    if (!scope || this.withdrawn || scope !== this.scope || state.status === "pending") return false;
    if (state.status === "uncertain") return true;
    if (!this.location.destination) return false;
    return mode === "idea" ? !!this.fields.title.trim() : webUrl(this.fields.source_url.trim()) !== null;
  }

  private prepare(mode: StartMode, scope?: string): Attempt | undefined {
    if (!scope || !this.canSave(mode, scope)) return;
    if (this.state.status === "uncertain") return this.state.attempt;
    const location = this.location.destination;
    if (!location) return;
    const body = JSON.stringify({ ...this.fields, start_id: newId(), location_id: location.id });
    return { scope, body, location: location.name };
  }
}

function confirmation(state: State, ready: boolean, cancel: () => void) {
  return html`<div class=${intakeClass("actions")}>
    ${button(state.status === "uncertain" ? "Retry save" : "Save to Library", undefined, { type: "submit", disabled: !ready })}
    ${button("Cancel", cancel, { secondary: true, disabled: state.status === "pending" })}
  </div>`;
}

function feedback(state: State) {
  if (state.status === "pending") return html`<p role="status">Saving project…</p>`;
  return state.problem ? alert("start_failed", state.problem) : nothing;
}
