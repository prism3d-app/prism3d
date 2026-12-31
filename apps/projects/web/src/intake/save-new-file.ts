import type { SavedRevision } from "@prism3d/shared/library";
import type { Mutation, RequestContext } from "@prism3d/shared/runtime";
import { filesResource, refreshFilesKeys } from "../project-files/file-api";
import {
  errorMessage,
  LibraryReadError,
  libraryResource,
  projectResource,
  readDestinations,
  type StorageLocation,
} from "../screen/library";
import { projectsOwner } from "../screen/owner";
import { upload } from "../screen/upload";
import { groupTimeout } from "./import-attempts";
import { confirmedMiss, groupProjectId, object, receipt } from "./receipt";
import { saveDerived } from "./save-derived-file";

/** One new file, in a project that is there or in one that the save creates. */
export interface NewFile {
  /** The same for every try, so that Library never saves the file twice. */
  readonly id: string;
  readonly entry: string;
  readonly file: File;
  readonly isOwnDesign: boolean;
  readonly derivedFrom?: SavedRevision;
  readonly destination: { readonly project: string } | { readonly title: string };
  /** An earlier try may have been saved. Its answer never came. */
  readonly isUnconfirmed: boolean;
}

export type SaveOutcome =
  /** `isEarlier` when Library may have the file of an earlier try and not this one. */
  | {
      readonly status: "saved";
      readonly project: string;
      readonly fileId: string;
      readonly revision: string;
      readonly isEarlier: boolean;
    }
  /** Without a message, Library could not be reached. */
  | { readonly status: "failed"; readonly isUnconfirmed: boolean; readonly message?: string | undefined };

interface Saved {
  readonly project: string;
  readonly fileId: string;
  readonly revision: string;
}
type Found = Saved | "none" | "unknown";
interface Refusal {
  readonly message: string | undefined;
  /** Library read the request and saved nothing. */
  readonly isFinal: boolean;
}

class CannotSave extends Error {}

function reason(error: unknown) {
  if (error instanceof CannotSave) return error.message;
  const isGone = error instanceof LibraryReadError && (error.status === 403 || error.status === 404);
  return isGone ? "This project is no longer available." : undefined;
}

const failed = (isUnconfirmed: boolean, message?: string): SaveOutcome => ({
  status: "failed",
  isUnconfirmed,
  message,
});

const json = (response: Response): Promise<unknown> => response.json().catch(() => null);

function savedFile(reply: unknown, entry: string) {
  const project = groupProjectId(reply, { destination: { type: "new" }, entries: [{ id: entry }] });
  const entries = object(reply) ? reply["entries"] : undefined;
  const [first]: unknown[] = Array.isArray(entries) ? entries : [];
  const { file_id: fileId, revision_id: revision } = object(first) ? first : {};
  return project && typeof fileId === "string" && typeof revision === "string"
    ? { project, fileId, revision }
    : undefined;
}

/** What Library says of every try so far. */
async function find(context: RequestContext, { id, entry }: NewFile, scope: string): Promise<Found> {
  const response = await receipt(context, id, scope).catch(() => null);
  if (response?.status === 200) return savedFile(await json(response), entry) ?? "unknown";
  return response && confirmedMiss(response, scope) ? "none" : "unknown";
}

function newProjectLocation(locations: readonly StorageLocation[]) {
  const available = locations.filter((location) => location.available);
  const chosen =
    available.find((location) => location.is_default) ?? (available.length === 1 ? available[0] : undefined);
  if (chosen) return chosen.id;
  throw new CannotSave("Library’s default storage location isn’t available. Check it in Settings, under Library.");
}

async function place(context: RequestContext, { destination, entry }: NewFile) {
  if ("title" in destination) {
    const location_id = newProjectLocation(await readDestinations(context));
    const created = { type: "new", initial_entry_id: entry, title: destination.title };
    return { location_id, destination: created, target: { type: "initial_model" } };
  }
  const [project, { generation }] = await Promise.all([
    projectResource(destination.project).read(context),
    filesResource(destination.project).read(context),
  ]);
  if (!project.can_move) throw new CannotSave("You can no longer edit this project.");
  const { location_id, location_revision } = project;
  const existing = { type: "existing", project_id: project.id, generation, location_revision };
  return { location_id, destination: existing, target: { type: "project" } };
}

async function send(context: RequestContext, save: NewFile, scope: string): Promise<Saved | Refusal | "unknown"> {
  const { target, ...where } = await place(context, save);
  const plan = {
    import_id: save.id,
    ...(save.isOwnDesign && { storage_basis: "own_design" }),
    ...where,
    entries: [{ id: save.entry, target }],
  };
  const body = new FormData();
  body.set("plan", JSON.stringify(plan));
  body.set(save.entry, save.file);
  const response = await upload(context, "library/grouped", body, "", scope, groupTimeout).catch(() => null);
  if (!response) return "unknown";
  const reply = await json(response);
  if (response.ok) return savedFile(reply, save.entry) ?? "unknown";
  const message = errorMessage(object(reply) ? reply["error"] : undefined, "") || undefined;
  return { message, isFinal: response.status < 500 };
}

/** Sends it, and asks after it when the answer does not say that it is there. */
async function transfer(context: RequestContext, file: NewFile, scope: string): Promise<SaveOutcome> {
  const sent = await send(context, file, scope);
  if (typeof sent === "object" && "project" in sent) return { status: "saved", ...sent, isEarlier: false };
  // This try, or one before it, can have been saved without its answer.
  const found = await find(context, file, scope);
  if (typeof found === "object") return { status: "saved", ...found, isEarlier: file.isUnconfirmed };
  if (sent === "unknown") return failed(true);
  return failed(found === "unknown" && (file.isUnconfirmed || !sent.isFinal), sent.message);
}

async function save(context: RequestContext, file: NewFile): Promise<SaveOutcome> {
  const { importScope: scope } = await libraryResource().read(context);
  if (!scope) return failed(file.isUnconfirmed);
  const earlier = file.isUnconfirmed ? await find(context, file, scope) : "none";
  if (earlier === "none") return transfer(context, file, scope);
  return earlier === "unknown" ? failed(true) : { status: "saved", ...earlier, isEarlier: true };
}

/** The runtime remembers what a write was given. The file is taken out of it when the write is over. */
export interface SaveNewFile {
  save: NewFile | undefined;
}

export const saveNewFile: Mutation<SaveNewFile, SaveOutcome> = {
  owner: projectsOwner,
  record: () => libraryResource().key,
  async write(input, context) {
    const { save: file } = input;
    if (!file) throw new TypeError("There is no file to save");
    try {
      return await (file.derivedFrom ? saveDerived(context, file, file.derivedFrom) : save(context, file));
    } catch (error) {
      // Nothing was sent yet, so what is known of an earlier try is still the same.
      return failed(file.isUnconfirmed, reason(error));
    } finally {
      input.save = undefined;
    }
  },
  effects(outcome, _, cache) {
    if (outcome.status === "saved") cache.invalidate(...refreshFilesKeys(outcome.project));
  },
};
