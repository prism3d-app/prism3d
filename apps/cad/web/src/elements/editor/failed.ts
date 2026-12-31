import { isRecord } from "@prism3d/shared/cad/shape";
import type { Failure } from "../../build/failure";
import type { Step } from "../../design/design";
import type { Shown } from "../../open/worker-side";

/** What the step points at there, in a word. The field is a path such as `input.edges.0`. */
function pointedAt({ input }: Step, field: string) {
  let value: unknown = { input };
  for (const key of field.split(".")) value = Object(value)[key];
  return isRecord(value) ? value["kind"] : "part";
}

const cutReasons = {
  empty: "This cut would remove the whole body.",
  split: "This cut would split the body. Change the profile or depth to leave one solid.",
  "no-material": "This cut would not remove material from the chosen body.",
} as const;

function attachmentReason(problem: Extract<Failure, { reason: "attachment" }>["problem"]): string {
  switch (problem) {
    case "missing":
      return "The original STEP file is missing.";
    case "capacity":
      return "The STEP file is too large or complex to build.";
    case "no-solids":
      return "The STEP file contains no solids.";
    case "invalid-solid":
      return "The STEP file contains a solid that can’t be used for editing.";
    case "unsafe":
    case "damaged":
    case "unreadable":
      return "The original STEP file can’t be read safely.";
    default:
      return problem satisfies never;
  }
}

function reasonOf(step: Step, failure: Failure): string {
  switch (failure.reason) {
    case "missing":
      return `The ${pointedAt(step, failure.field)} it needs is gone.`;
    case "ambiguous":
      return `CAD can’t tell which ${pointedAt(step, failure.field)} it needs.`;
    case "attachment":
      return attachmentReason(failure.problem);
    case "impossible":
      return "Its shape can’t be made with these sizes.";
    case "sketch-plane":
      return failure.problem === "not-planar"
        ? "This sketch’s face is no longer flat."
        : "This sketch’s plane can’t keep its direction on that face.";
    case "extrude-end-face":
      return {
        "not-planar": "The end face is not flat.",
        "not-parallel": "The end face is not parallel to the sketch.",
        "not-ahead": "The end face is not ahead of the sketch in this direction.",
      }[failure.problem];
    case "projection":
      return "A projected edge can’t be drawn on this sketch’s plane.";
    case "cut":
      return cutReasons[failure.outcome];
    case "source":
      return "A step it needs failed.";
  }
}

/** The first step that failed, which can be why later ones did, and the reason in plain words. */
export function firstFailed({ state, failures }: Shown) {
  const step = state.design.steps.find(({ id }) => failures.has(id));
  const failure = step && failures.get(step.id);
  if (!failure) return undefined;
  return { name: step.name, reason: reasonOf(step, failure) };
}
