import type { FileDigest } from "@prism3d/shared/cad";
import type { Field, Fields, Input } from "../design/fields";
import type { EdgeReference, FaceReference, PartReference, Reference } from "../design/references";
import type { StepType } from "../design/step-types";
import type { Body, Curve, EdgeCurve, Engine, FaceFrame, FlatFace, Plane, Profile } from "../engine/engine";
import type { LineCurve } from "../engine/profile";

type ValueOf<F extends Field> = F extends { readonly kind: "formula" }
  ? number
  : F extends { readonly kind: "reference"; readonly to: readonly (infer K)[] }
    ? Extract<Reference, { readonly kind: K }>
    : F extends { readonly kind: "choice"; readonly from: readonly (infer C)[] }
      ? C
      : F extends { readonly kind: "attachment" }
        ? FileDigest
        : F extends { readonly kind: "item" }
          ? string
          : F extends { readonly kind: "flag" }
            ? boolean
            : F extends { readonly kind: "list"; readonly of: infer Item extends Field }
              ? readonly ValueOf<Item>[]
              : F extends { readonly kind: "group"; readonly fields: infer Inner extends Fields }
                ? InputOf<Inner>
                : never;

/** An input with its formulas worked out, in millimetres and degrees. */
export type InputOf<F extends Fields> = {
  readonly [K in keyof F]: ValueOf<F[K]> | (F[K] extends { readonly optional: true } ? undefined : never);
};

/** The engine calls a step can make. What it makes on the way is let go for it. */
export type Modeling = Pick<Engine, "extrude" | "revolve" | "combine" | "round" | "topology" | "volume" | "bounds">;

export interface SketchFrame extends FaceFrame {
  /** The body that owns the selected face at this sketch's place in history. */
  readonly support: string;
}

export type BuiltSketch = Profile & {
  readonly support?: string;
  readonly authored?: ReadonlyMap<string, Curve["kind"]>;
  readonly construction?: readonly LineCurve[];
  /** Model edges dropped onto the sketch plane. They are guides, and are not in the outline. */
  readonly projected?: readonly Curve[];
};

/** What a step can see: what the steps before it left. Asking for something that is gone fails the step. */
export interface Site {
  readonly step: string;
  readonly engine: Modeling;
  readonly bodies: ReadonlyMap<string, Body>;
  /** A private copy of a file declared by this step, or undefined when it is missing. */
  attachment(file: FileDigest): Uint8Array | undefined;
  importStep(file: FileDigest): readonly Body[];
  body(reference: Extract<Reference, { readonly kind: "body" }>): Body;
  sketch(reference: Extract<Reference, { readonly kind: "step" | "item" }>): BuiltSketch;
  /** The body that a face, edge or corner is on, and its place in that body's topology. */
  find(reference: PartReference): { readonly body: string; readonly index: number };
  /** The exact shape of an edge, or nothing when it is neither straight nor part of a circle. */
  edge(reference: EdgeReference): EdgeCurve | undefined;
  flatFace(reference: FaceReference): FlatFace | undefined;
  frame(reference: FaceReference, plane: Plane): { readonly frame: FaceFrame; readonly support: string };
}

export interface Made {
  /** Every body there is after this step. A new one is named after the step: `s_52de/1`. */
  readonly bodies?: ReadonlyMap<string, Body>;
  readonly sketch?: BuiltSketch;
}

/** A step type with how to build it. */
export interface BuildStep extends StepType {
  run(input: Input, site: Site): Made;
}

/** Ties what `run` is given to the fields it was checked with. */
export function buildStep<const F extends Fields>(step: {
  readonly type: string;
  readonly version: number;
  readonly fields: F;
  readonly fixedFirst?: StepType["fixedFirst"];
  readonly mesh?: StepType["mesh"];
  readonly invalidField?: StepType["invalidField"];
  run(input: InputOf<F>, site: Site): Made;
}): BuildStep & { readonly fields: F; run(input: InputOf<F>, site: Site): Made } {
  // The builder has already read and evaluated this input according to these fields.
  return { ...step, run: (input: Input | InputOf<F>, site: Site) => step.run(input as InputOf<F>, site) };
}
