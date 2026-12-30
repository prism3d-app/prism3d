import type { BuiltSketch, SketchFrame } from "../build/build-step";
import type { BuiltBody } from "../build/builder";
import type { FaceRepair, FaceRepairSite } from "../build/face-repair";
import type { Failure } from "../build/failure";
import type { DesignState } from "../design/history";

export type BuildResult = Pick<Snapshot, "isBuilding" | "isPaused" | "view" | "failures" | "stopped"> & {
  readonly repairSite?: FaceRepairSite | undefined;
};

export interface View {
  /** The state it was built from. It is older than the design while that builds, and when a step fails. */
  readonly number: number;
  readonly bodies: readonly BuiltBody[];
  readonly sketchFrames?: ReadonlyMap<string, SketchFrame>;
  readonly sketches: ReadonlyMap<string, BuiltSketch>;
}

export interface Snapshot {
  readonly state: DesignState;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly isBuilding: boolean;
  /** The person stopped building. The view stays as it is until `retry`, or until the design is what it shows again. */
  readonly isPaused: boolean;
  /** The last result in which every step worked. */
  readonly view?: View | undefined;
  /** The steps that failed in the newest result, and why. */
  readonly failures: ReadonlyMap<string, Failure>;
  /** The first failed step's repairable face, for this snapshot's design number only. */
  readonly repair?: FaceRepair | undefined;
  /** The engine ran out of memory, could not start or broke. The design is safe, and a change or `retry` starts it. */
  readonly stopped?: "memory" | "fault" | undefined;
}
