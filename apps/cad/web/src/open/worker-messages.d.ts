import type { SketchFrame } from "../build/build-step";
import type { FacePreviewRequest } from "../build/extrude-face-preview";
import type { FacePick } from "../build/face-repair";
import type { Measurement, ViewPart } from "../build/measurement";
import type { SolidPreview } from "../build/solid-preview";
import type { Design, Maker } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { RecoveryFiles, SourceFiles } from "../design/source-files";
import type { ExportBody, Exported, ExportFile } from "../export/write";
import type { Snapshot } from "../session/session";
import type { StepInspection, StepRefused } from "../step/inspection";
import type { CutPreview } from "./cut-preview";
import type { Drawn } from "./drawing";
import type { FacePreviewReply } from "./extrude-face-preview";
import type { Kept, Place } from "./keeper";
import type { SavedDesign } from "./saved-design";

export type Answer = Outcome<readonly string[]>;

/** A step or a change of size, made from the state numbered `seen`. `id` pairs it with its answer. */
interface Change {
  readonly type: "run";
  readonly id: number;
  readonly command: unknown;
  readonly seen: number;
  readonly by?: Maker;
  readonly files?: SourceFiles | undefined;
}

/** Where to keep changes, and the starting number when a new worker takes over. */
export interface Keeping {
  readonly place?: Place | undefined;
  readonly isChanged?: boolean | undefined;
  readonly number?: number | undefined;
}

/** Immutable source bytes sent alongside their design, never inside a public snapshot. */
export type { RecoveryFiles };

interface Recovering {
  readonly sources?: RecoveryFiles | undefined;
}

export type ToWorker =
  | ({ readonly type: "open"; readonly design: Design } & Keeping & Recovering)
  | { readonly type: "inspect-step"; readonly file: Blob; readonly name: string }
  /** Accept the exchange already held in this worker. */
  | ({ readonly type: "open-step" } & Pick<Keeping, "place">)
  /** A replacement worker must recover the source attachment, but keep the current design and step IDs. */
  | ({ readonly type: "restore-step"; readonly file: Blob; readonly design: Design } & Keeping)
  /** A `.cad` file. It is copied only when it is read. `design` is what it has become since, when it was changed. */
  | ({ readonly type: "read"; readonly file: Blob; readonly design?: Design | undefined } & Keeping & Recovering)
  | Change
  | { readonly type: "undo" | "redo"; readonly id: number }
  | { readonly type: "pause" }
  | { readonly type: "retry" }
  /** A query against the view's number, which need not be the current design number. */
  | { readonly type: "measure"; readonly id: number; readonly seen: number; readonly picks: readonly ViewPart[] }
  | {
      readonly type: "preview-solid";
      readonly id: number;
      readonly seen: number;
      readonly request: SolidPreview;
    }
  | {
      readonly type: "preview-cut";
      readonly id: number;
      readonly seen: number;
      readonly input: unknown;
      readonly editing?: unknown;
    }
  | { readonly type: "prepare-face-repair"; readonly id: number; readonly seen: number }
  | { readonly type: "draw-after-step"; readonly id: number; readonly seen: number; readonly step: string }
  | { readonly type: "extrude-face"; readonly id: number; readonly seen: number; readonly request: FacePreviewRequest }
  | { readonly type: "replace-face"; readonly id: number; readonly seen: number; readonly part: FacePick }
  /** A file of these bodies of the view with that number. `title` is the design's name. */
  | {
      readonly type: "export";
      readonly id: number;
      readonly seen: number;
      readonly bodies: readonly ExportBody[];
      readonly file: ExportFile;
      readonly title: string;
    }
  /** Answered with `packed`, once what is building is built. */
  | { readonly type: "pack"; readonly id: number }
  /** The state with this number is that revision. The design is let go of unless the design has changed since. */
  | { readonly type: "saved"; readonly number: number; readonly name: string; readonly revision: SavedDesign }
  /** Answered with `closed` once every change is kept. */
  | { readonly type: "close" };

/** What the page shows. The shapes stay in the worker: sending them with every update would be slow. */
export interface Shown extends Omit<Snapshot, "view"> {
  /**
   * The bodies of the last good result, and the state it was built from. Until there is one, they are from the result
   * saved in the file, and the number is 0 when that is older than the design.
   */
  readonly view?: { readonly number: number; readonly bodies: readonly string[] } | undefined;
  /** Resolved during the build of `view.number`, at each face-backed sketch's own place in history. */
  readonly sketchFrames?: ReadonlyMap<string, SketchFrame> | undefined;
  /**
   * Set when the design can be viewed but not changed: the steps this version cannot run. Empty when the whole file has
   * a newer format, and then `state` has nothing of the design.
   */
  readonly unavailable?: readonly string[] | undefined;
  /** The step that is being built. */
  readonly step?: string | undefined;
  /** Set once the design has changes that are kept in this browser. */
  readonly kept?: Kept | undefined;
  /** The ID of the unsaved design that they are kept as. It changes when another tab has changed that design too. */
  readonly draft?: string | undefined;
}

/** Why a file was not opened. `failed` is a fault of CAD and not of the file. */
export type Refused = "damaged" | "not-a-design" | "too-large" | "failed";
export type { StepRefused } from "../step/inspection";

export type FromWorker =
  | ({ readonly type: "shown"; readonly shown: Shown } & Recovering)
  | {
      readonly type: "step-inspected";
      readonly inspection: StepInspection;
      readonly design: Design;
      readonly source: Blob;
    }
  | { readonly type: "step-refused"; readonly reason: StepRefused }
  | Drawn
  | { readonly type: "sketch-lines"; readonly outlines: ReadonlyMap<string, Float32Array> }
  /** Only this is different: the step that is being built, or that the design is no longer kept in this browser. */
  | { readonly type: "changed"; readonly change: Pick<Shown, "step"> | Pick<Shown, "kept"> }
  | { readonly type: "refused"; readonly reason: Refused }
  | { readonly type: "closed" }
  /** The `.cad` file of the state with that number. Without a file it is too large, or it could not be written. */
  | { readonly type: "packed"; readonly id: number; readonly number: number; readonly file?: Blob | undefined }
  /** Without a file the view has changed, or it could not be written. */
  | { readonly type: "exported"; readonly id: number; readonly exported?: Exported | undefined }
  | { readonly type: "measured"; readonly id: number; readonly measurement: Measurement | undefined }
  /** A separate draw packet, never part of the published drawing stream. */
  | SeparateDrawing<"face-repair-drawn">
  | SeparateDrawing<"solid-preview-drawn">
  | SeparateDrawing<"after-step-drawn">
  | { readonly type: "cut-preview-drawn"; readonly id: number; readonly preview: CutPreview | undefined }
  | { readonly type: "extrude-face-result"; readonly id: number; readonly result: FacePreviewReply | undefined }
  /** An undo or redo has no outcome. */
  | { readonly type: "answer"; readonly id: number; readonly outcome?: Answer | undefined };

type DrawingReply = "face-repair-drawn" | "solid-preview-drawn" | "after-step-drawn";

export interface SeparateDrawing<Type extends DrawingReply = DrawingReply> {
  readonly type: Type;
  readonly id: number;
  readonly drawing: Drawn | undefined;
}
