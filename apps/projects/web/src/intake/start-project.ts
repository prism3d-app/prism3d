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

  constructor(private readonly host: ReactiveControllerHost) {
    this.location = new LocationChoice(host);
  }

  use(runtime?: BrowserRuntime) {
    this.location.use(runtime);
  }

  reset(bookmark?: Bookmark) {
    this.fields = {
      title: bookmark?.title.slice(0, 160) ?? "",
      source_url: bookmark?.url ?? "",
      creator: "",
      license: "",
    };
    this.location.reset();
    this.state = { status: "editing" };
  }

  render(options: Options) {
    const { mode, scope, cancel } = options;
    const state = this.state;
    const attempt = "attempt" in state ? state.attempt : undefined;
    const pending = state.status === "pending";
    const changed = !!attempt && attempt.scope !== scope;
    const address = this.fields.source_url.trim();
    const validAddress = webUrl(address) !== null;
    const valid = mode === "idea" ? !!this.fields.title.trim() : validAddress;
    const canSubmit = !changed && !pending && !!(attempt || (scope && this.location.destination && valid));
    const save = () => {
      if (canSubmit) void this.submit(options, attempt);
    };
    const submit = (event: SubmitEvent) => {
      event.preventDefault();
      save();
    };
    return html`<form class=${intakeClass("grid")} aria-label=${mode === "idea" ? "Write an idea" : "Save a link"}
      novalidate ?data-unsaved=${Boolean(attempt || Object.values(this.fields).some(Boolean))} @submit=${submit}>
      <section class=${`card ${intakeClass("panel")}`}>
        <p class=${intakeClass("label")}>${mode === "idea" ? "Idea only" : "Link only"}</p>
        ${this.text("Project title", "title", !!attempt, { max: 160, required: mode === "idea", hint: mode === "reference" ? "Optional. Defaults to the site name." : undefined })}
        ${mode === "reference" ? this.referenceFields(!!attempt, !!address && !validAddress) : nothing}
        <div class=${intakeClass("actions")}>
          ${
            attempt
              ? button("Retry save", save, { disabled: !canSubmit })
              : button("Save to Library", undefined, { type: "submit", disabled: !canSubmit })
          }
          ${button("Cancel", cancel, { secondary: true, disabled: pending })}
        </div>
        ${feedback(state, changed)}
      </section>
      <aside class=${`card ${intakeClass("panel")}`}>
        <p class=${intakeClass("label")}>Details</p><h3>Saved in Library</h3>
        ${this.location.render(!!attempt, attempt?.location)}
        <p>Anyone signed in to this workspace can open this project. No file is uploaded and no address is fetched.</p>
      </aside>
    </form>`;
  }

  private referenceFields(disabled: boolean, invalid: boolean) {
    return html`${this.text("Web address", "source_url", disabled, {
      type: "url",
      required: true,
      invalid,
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

  private async submit({ runtime, scope, saved }: Options, existing?: Attempt) {
    const location = this.location.destination;
    const attempt = existing ?? (location && scope ? this.attempt(scope, location) : undefined);
    if (!attempt) return;
    const pending: State = { status: "pending", attempt };
    this.state = pending;
    this.host.requestUpdate();
    const session = runtime.session;
    const outcome = await runtime
      .mutate(start, attempt)
      .catch((): Outcome => ({ status: "uncertain", message: unconfirmed }));
    if (this.state !== pending || session !== runtime.session) return;
    if (outcome.status === "saved") {
      this.reset();
      saved(outcome.project);
      return;
    }
    this.state =
      outcome.status === "uncertain" || existing
        ? { status: "uncertain", attempt, problem: outcome.message }
        : { status: "editing", problem: outcome.message };
    this.host.requestUpdate();
  }

  private attempt(scope: string, location: { id: string; name: string }) {
    const body = JSON.stringify({ ...this.fields, start_id: newId(), location_id: location.id });
    return { scope, body, location: location.name };
  }
}

function feedback(state: State, changed: boolean) {
  if (changed) return alert("profile_changed", "Your profile changed. Start a new project to continue.");
  if (state.status === "pending") return html`<p role="status">Saving project…</p>`;
  return state.problem ? alert("start_failed", state.problem) : nothing;
}
