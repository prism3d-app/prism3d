import type { RequestContext, Resource, WriteEffects } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import { libraryResource, type Project, projectApi, projectResource } from "../../screen/library";
import { json, LibraryReadError, projectsOwner } from "../../screen/owner";
import {
  isOrganization,
  listedChoice,
  type OrganizationChange,
  type ProjectOrganization,
  priorities,
  stages,
  statuses,
} from "../../screen/project-organization";
import { banner, detailId, fieldValue, focusId } from "./ui";
import type { DetailVisit } from "./visit";
import "./organization.css";

const writeTimeoutMs = 15_000;
type Status = ProjectOrganization["status"];
const statusActions: Record<Status, ReadonlyArray<{ label: string; value: Status }>> = {
  active: [
    { label: "Set aside", value: "set_aside" },
    { label: "Complete", value: "completed" },
  ],
  set_aside: [{ label: "Resume", value: "active" }],
  completed: [{ label: "Reopen", value: "active" }],
};

export class OrganizationEditor {
  private readonly headingId = detailId("organization");
  private readonly statusId = detailId("organization-status");
  private pending: OrganizationChange | undefined;
  private failed = false;
  private focusStatus = false;

  constructor(
    private readonly host: LitElement,
    private readonly visit: DetailVisit,
  ) {}

  reset() {
    this.pending = undefined;
    this.failed = false;
    this.focusStatus = false;
  }

  updated() {
    const organization = this.visit.record?.organization;
    if (organization) this.syncChoices(organization);
    if (!this.focusStatus) return;
    this.focusStatus = false;
    focusId(this.host, this.statusId);
  }

  render({ organization }: Project) {
    const { pending } = this;
    return html`<section class="card projects-project-detail-organization" aria-labelledby=${this.headingId}>
      <h3 id=${this.headingId} class="projects-project-detail-section-title">Project details</h3>
      <p class="projects-project-detail-organization-note">Shared with the workspace. Organization is optional.</p>
      ${choice("stage", "Stage", stages, this.changeStage, Boolean(pending))}
      ${choice("priority", "Priority", priorities, this.changePriority, Boolean(pending))}
      ${this.renderStatus(organization.status)}
      ${pending ? html`<p class="projects-project-detail-organization-note" aria-live="polite">Saving…</p>` : nothing}
      ${this.failed ? banner("organization_save_failed", "Could not save the change. Try again.") : nothing}
    </section>`;
  }

  private syncChoices(organization: ProjectOrganization) {
    const { pending } = this;
    const stage = pending?.field === "stage" ? pending.value : organization.stage;
    const priority = pending?.field === "priority" ? pending.value : organization.priority;
    // Set the value after Lit has attached the options, including on the first render.
    for (const select of this.host.querySelectorAll<HTMLSelectElement>(
      ".projects-project-detail-organization-select",
    )) {
      const value = select.name === "stage" ? (stage ?? "") : priority;
      if (select.value !== value) select.value = value;
    }
  }

  private renderStatus(status: Status) {
    return html`<div class="projects-project-detail-organization-field">
      <span>Status</span>
      <strong id=${this.statusId} tabindex="-1" role="status" aria-label="Status" data-status=${status}>
        ${statuses[status]}</strong>
    </div>
    <div class="projects-project-detail-organization-actions">
      ${statusActions[status].map(
        ({ label, value }, index) => html`<button type="button"
        class=${`btn ${index === 0 ? "btn-primary" : "btn-secondary"} projects-project-detail-organization-action`}
        aria-disabled=${Boolean(this.pending)} @click=${() => void this.save({ field: "status", value })}>
        ${label}</button>`,
      )}
    </div>`;
  }

  private changeStage = (event: Event) => {
    const value = fieldValue(event);
    if (value === "" || listedChoice(stages, value)) void this.save({ field: "stage", value: value || null });
  };

  private changePriority = (event: Event) => {
    const value = fieldValue(event);
    if (listedChoice(priorities, value)) void this.save({ field: "priority", value });
  };

  private async save(change: OrganizationChange) {
    const { runtime, resource, record } = this.visit;
    if (!runtime || !resource || !record || this.pending || record.organization[change.field] === change.value) return;
    this.pending = change;
    this.failed = false;
    this.host.requestUpdate();
    const id = record.id;
    await runtime
      .mutate(
        {
          owner: projectsOwner,
          record: () => projectResource(id).key,
          write: (action, context) => writeOrganization(id, action, context),
          effects: (organization, action, cache) => this.saved(id, resource, organization, action, cache),
        },
        change,
      )
      .catch((error: unknown) => this.saveFailed(change, error));
    if (this.pending !== change) return;
    this.pending = undefined;
    this.host.requestUpdate();
  }

  private saveFailed(change: OrganizationChange, error: unknown) {
    if (this.pending !== change) return;
    this.failed = true;
    if (error instanceof LibraryReadError && [401, 403, 404].includes(error.status)) this.visit.project.retry();
  }

  private saved(
    id: string,
    resource: Resource<Project>,
    organization: ProjectOrganization,
    change: OrganizationChange,
    cache: WriteEffects,
  ) {
    const { record } = this.visit;
    if (this.pending === change && record?.id === id) {
      const active = this.host.ownerDocument.activeElement;
      this.focusStatus =
        change.field === "status" &&
        Boolean(active?.matches(".projects-project-detail-organization-action") && this.host.contains(active));
      cache.replace(resource, { ...record, organization });
    }
    cache.invalidate(projectResource(id).key, libraryResource().key);
  }
}

async function writeOrganization(id: string, change: OrganizationChange, context: RequestContext) {
  const response = await context.request(`${projectApi(id)}/organization`, {
    ...json("PATCH", change),
    signal: AbortSignal.timeout(writeTimeoutMs),
  });
  if (!response.ok) throw new LibraryReadError(response.status);
  const organization: unknown = await response.json();
  if (!isOrganization(organization) || organization[change.field] !== change.value)
    throw new Error("Invalid project organization confirmation");
  return organization;
}

function choice(
  name: "stage" | "priority",
  label: string,
  choices: Record<string, string>,
  change: (event: Event) => void,
  busy: boolean,
) {
  return html`<label class="projects-project-detail-organization-field">${label}
    <select class="projects-project-detail-input projects-project-detail-organization-select"
      name=${name} ?disabled=${busy} @change=${change}>
      ${name === "stage" ? html`<option value="">Not set</option>` : nothing}
      ${Object.entries(choices).map(([key, title]) => html`<option value=${key}>${title}</option>`)}
    </select>
  </label>`;
}
