import { type SavedRevision, sameRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import type { WriteLoss } from "./editable-audit";
import type { EditableWrite } from "./editable-save";
import { sameLibraryAccess } from "./library";
import type { OpenModel } from "./open-model";

type Destination =
  | { readonly kind: "revision"; readonly from: SavedRevision }
  | { readonly kind: "derived"; readonly from: SavedRevision }
  | { readonly kind: "choose-project" };

type Transfer = {
  readonly destination: Destination;
  readonly fileName: string;
  readonly plateCount: number;
};

export type ReadyLibrarySave = {
  readonly status: "ready";
  readonly transfer: Transfer;
  readonly losses: readonly WriteLoss[];
  /** Projects asks for bytes only after confirmation. A review is never permission to supply obsolete bytes. */
  readonly give: () => Promise<Blob | undefined>;
  readonly accept: (saved: SavedRevision, file: Blob) => boolean;
};
type Refused = { readonly status: "stale" | "cancelled" | "too-large" | "unavailable" | "library-unavailable" };
type Review = {
  readonly status: "review";
  readonly transfer: Transfer;
  readonly losses: readonly WriteLoss[];
  readonly confirm?: (cancel?: AbortSignal) => Promise<LibrarySaveReview>;
};
export type LibrarySaveReview = ReadyLibrarySave | Refused | Review;

const savedHere = new WeakMap<OpenModel, { readonly session: Session; readonly saved: SavedRevision }>();

export function currentLibraryRevision(model: OpenModel, runtime: BrowserRuntime) {
  const last = savedHere.get(model);
  return last && last.session === runtime.session ? last.saved : model.library?.saved;
}

function transferFor(model: OpenModel, runtime: BrowserRuntime): Transfer | undefined {
  if (model.shown.status !== "ready") return;
  const from = currentLibraryRevision(model, runtime);
  const destination: Destination = from
    ? { kind: savedHere.has(model) || model.shown.format === "3mf" ? "revision" : "derived", from: { ...from } }
    : { kind: "choose-project" };
  const fileName =
    destination.kind === "revision" ? destination.from.fileName : `${model.name.replace(/(?<=.)\.[^.]+$/, "")}.3mf`;
  return { destination, fileName, plateCount: model.plates.length };
}

type Attempt = { readonly model: OpenModel; readonly session: Session; readonly current: () => boolean };

function reviewStep(
  result: Extract<EditableWrite, { status: "review" }>,
  transfer: Transfer,
  attempt: Attempt,
): Review {
  const step = { status: "review", transfer, losses: result.losses } as const;
  const { confirm } = result;
  if (!confirm) return step;
  return {
    ...step,
    confirm: async (cancel) => {
      if (!attempt.current()) return { status: "stale" };
      return reviewed(await confirm(cancel), transfer, attempt);
    },
  };
}

function sameDestination(destination: Destination, saved: SavedRevision) {
  if (destination.kind !== "revision") return false;
  const { from } = destination;
  return from.projectId === saved.projectId && from.fileId === saved.fileId && from.revisionId !== saved.revisionId;
}

function reviewed(result: EditableWrite, transfer: Transfer, attempt: Attempt): LibrarySaveReview {
  const { model, session, current } = attempt;
  if (!current()) return { status: "stale" };
  if (result.status === "review") return reviewStep(result, transfer, attempt);
  if (result.status !== "ready" && result.status !== "converted") return result;
  let given = false;
  return {
    status: "ready",
    transfer,
    losses: result.status === "converted" ? result.losses : [],
    give: async () => {
      if (!current() || !result.current()) return;
      given = true;
      return result.file;
    },
    accept(saved, file) {
      if (!given || file !== result.file || !current() || !sameDestination(transfer.destination, saved)) return false;
      given = false;
      savedHere.set(model, { session, saved });
      result.checkpoint();
      return true;
    },
  };
}

/** No Projects write occurs here. The caller must show the transfer and use the authorized Library save flow. */
export async function prepareLibrarySave(
  model: OpenModel,
  runtime: BrowserRuntime,
  cancel?: AbortSignal,
): Promise<LibrarySaveReview> {
  const session = runtime.session;
  if (!session || !runtime.apiBase("projects")) return { status: "library-unavailable" };
  const library = model.library;
  if (library && (library.runtime !== runtime || !sameLibraryAccess(library))) return { status: "stale" };
  const transfer = transferFor(model, runtime);
  if (!transfer) return { status: "unavailable" };
  const original = currentLibraryRevision(model, runtime);
  const current = () => {
    const now = currentLibraryRevision(model, runtime);
    return runtime.session === session && !model.signal.aborted && (original ? sameRevision(original, now) : !now);
  };
  return reviewed(await model.writeEditable(cancel), transfer, { model, session, current });
}
