import { isRecord } from "@prism3d/shared/cad/shape";
import type { SavedRevision } from "@prism3d/shared/library";
import type { Mutation } from "@prism3d/shared/runtime";

export type Item = {
  readonly job: string;
  readonly plate: string;
  readonly number: number;
  readonly name: string;
  readonly parent_revision_id?: string;
};
type Intent = { readonly save_id: string; readonly items: readonly Item[] };

export type Destination =
  { readonly type: "existing"; readonly project_id: string } | { readonly type: "new"; readonly title: string };
export type SaveInput =
  | {
      readonly kind: "library";
      readonly intent: Intent & { readonly destination: string };
      readonly source: SavedRevision;
    }
  | {
      readonly kind: "device";
      readonly intent: Intent & { readonly destination: Destination };
      readonly source: File;
      readonly projectTitle: string;
    };

export type SavedSlice = { readonly status: "saved"; readonly project: string; readonly revisions: readonly string[] };
type Failed = { readonly status: "failed"; readonly code: string; readonly uncertain: boolean };
export type Receipt = SavedSlice | Failed;

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
export const failed = (code: string, uncertain = true): Failed => ({ status: "failed", code, uncertain });

function receipt(save: SaveInput, value: unknown): SavedSlice | undefined {
  if (!isRecord(value)) return undefined;
  const { project_id: project, source_revision_id: source, revisions } = value;
  if (!uuid(project) || !uuid(source) || !sameDestination(save, project, source)) return undefined;
  const ids = revisionsFor(save.intent.items, revisions);
  if (!ids || ids.includes(source)) return undefined;
  return { status: "saved", project, revisions: ids };
}

function sameDestination(save: SaveInput, project: string, source: string) {
  if (save.kind === "library") return project === save.intent.destination && source === save.source.revisionId;
  const where = save.intent.destination;
  return where.type === "new" || where.project_id === project;
}

function revisionsFor(items: readonly Item[], value: unknown) {
  if (!Array.isArray(value) || value.length !== items.length) return undefined;
  const ids = items.map(({ job, plate }, i) => matchRevision(value[i], job, plate));
  return ids.every(uuid) && new Set(ids).size === ids.length ? ids : undefined;
}

function matchRevision(value: unknown, job: string, plate: string) {
  return isRecord(value) && value["job"] === job && value["plate"] === plate ? value["revision_id"] : undefined;
}

function requestBody(save: SaveInput) {
  if (save.kind === "library") {
    return { body: JSON.stringify(save.intent), headers: { "content-type": "application/json" } };
  }
  const body = new FormData();
  body.set("plan", JSON.stringify(save.intent));
  body.set("source", save.source);
  return { body, headers: { "x-prism3d-upload": "1" } };
}

export const saveSlice: Mutation<SaveInput, Receipt> = {
  owner: { id: "slicer" },
  transient: true,
  record: () => ["save-results"],
  async write(save, { request }) {
    const action = save.kind === "library" ? "save" : "save-device";
    const response = await request(`results/${action}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1_200_000),
      ...requestBody(save),
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = isRecord(value) ? value["code"] : undefined;
      const status = response.status;
      return failed(
        typeof code === "string" ? code : `http_${status}`,
        status >= 500 || status === 408 || status === 409,
      );
    }
    return receipt(save, value) ?? failed("lost_reply");
  },
};
