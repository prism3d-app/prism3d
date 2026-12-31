import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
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

type Ready = {
  readonly status: "ready";
  readonly transfer: Transfer;
  readonly losses: readonly WriteLoss[];
  /** Projects asks for bytes only after confirmation. A review is never permission to supply obsolete bytes. */
  readonly give: () => Promise<Blob | undefined>;
};
type Refused = { readonly status: "stale" | "cancelled" | "too-large" | "unavailable" | "library-unavailable" };
type Review = {
  readonly status: "review";
  readonly transfer: Transfer;
  readonly losses: readonly WriteLoss[];
  readonly confirm?: (cancel?: AbortSignal) => Promise<Ready | Refused | Review>;
};

function transferFor(model: OpenModel): Transfer | undefined {
  if (model.shown.status !== "ready") return;
  const from = model.library?.saved;
  const destination: Destination = from
    ? { kind: model.shown.format === "3mf" ? "revision" : "derived", from: { ...from } }
    : { kind: "choose-project" };
  const fileName =
    destination.kind === "revision" ? destination.from.fileName : `${model.name.replace(/(?<=.)\.[^.]+$/, "")}.3mf`;
  return { destination, fileName, plateCount: model.plates.length };
}

function reviewStep(
  result: Extract<EditableWrite, { status: "review" }>,
  transfer: Transfer,
  current: () => boolean,
): Review {
  const step = { status: "review", transfer, losses: result.losses } as const;
  const { confirm } = result;
  if (!confirm) return step;
  return {
    ...step,
    confirm: async (cancel) => {
      if (!current()) return { status: "stale" };
      return reviewed(await confirm(cancel), transfer, current);
    },
  };
}

function reviewed(result: EditableWrite, transfer: Transfer, current: () => boolean): Ready | Review | Refused {
  if (!current()) return { status: "stale" };
  if (result.status === "review") return reviewStep(result, transfer, current);
  if (result.status !== "ready" && result.status !== "converted") return result;
  return {
    status: "ready",
    transfer,
    losses: result.status === "converted" ? result.losses : [],
    give: async () => (current() && result.current() ? result.file : undefined),
  };
}

/** No Projects write occurs here. The caller must show the transfer and use the authorized Library save flow. */
export async function prepareLibrarySave(
  model: OpenModel,
  runtime: BrowserRuntime,
  cancel?: AbortSignal,
): Promise<Ready | Review | Refused> {
  const session = runtime.session;
  if (!session || !runtime.apiBase("projects")) return { status: "library-unavailable" };
  const library = model.library;
  if (library && (library.runtime !== runtime || !sameLibraryAccess(library))) return { status: "stale" };
  const transfer = transferFor(model);
  if (!transfer) return { status: "unavailable" };
  const current = () => runtime.session === session && !model.signal.aborted;
  return reviewed(await model.writeEditable(cancel), transfer, current);
}
