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

function reasonOf(step: Step, failure: Failure) {
  switch (failure.reason) {
    case "missing":
      return `The ${pointedAt(step, failure.field)} it needs is gone.`;
    case "ambiguous":
      return `CAD can’t tell which ${pointedAt(step, failure.field)} it needs.`;
    case "impossible":
      return "Its shape can’t be made with these sizes.";
    case "source":
      return "A step it needs failed.";
    default:
      return failure satisfies never;
  }
}

/** The first step that failed, which can be why later ones did, and the reason in plain words. */
export function firstFailed({ state, failures, view }: Shown) {
  const step = state.design.steps.find(({ id }) => failures.has(id));
  const failure = step && failures.get(step.id);
  if (!failure) return undefined;
  return { name: step.name, reason: `${reasonOf(step, failure)}${view ? " The last good model is shown." : ""}` };
}
