import { type Change, type Context, changed, command, type Run } from "./change";
import { badFormula } from "./checks";
import type { Design } from "./design";
import { parameterCommands } from "./parameter-commands";
import { accept, invalid, type Outcome, type Refusal, refuse } from "./refusal";
import { isList, isRecord, oneOf } from "./shape";
import { stepCommands } from "./step-commands";

/** More than one edit needs. It bounds what an agent can ask for at once. */
export const MAX_GROUP = 200;

const single: Readonly<Record<string, Run>> = {
  ...parameterCommands,
  ...stepCommands,
  "design.units": command({ type: oneOf("design.units"), units: oneOf("mm", "in") }, (design, { units }) =>
    changed({ ...design, units }),
  ),
};

/** Where in the command, or where else in the design, a formula no longer works. */
function formulaRefusal(command: Readonly<Record<string, unknown>>, change: Change, context: Context) {
  const bad = badFormula(change.design, context.types);
  if (!bad) return undefined;
  const { problem, ...place } = bad;
  const own = [...change.added, command["parameter"], command["step"]];
  const field = "field" in place ? place.field : "value";
  if ("step" in place) {
    const elsewhere = own.includes(place.step) ? {} : { step: place.step };
    return refuse({ code: "formula", field, ...problem, ...elsewhere });
  }
  const elsewhere = own.includes(place.parameter) ? {} : { parameter: place.parameter };
  return refuse({ code: "formula", field, ...problem, ...elsewhere });
}

function runOne(design: Design, given: unknown, context: Context): Outcome<Change> {
  if (!isRecord(given)) return invalid("");
  const type = given["type"];
  const run = typeof type === "string" && Object.hasOwn(single, type) ? single[type] : undefined;
  if (!run) return invalid("type");
  const outcome = run(design, given, context);
  return outcome.ok ? (formulaRefusal(given, outcome.value, context) ?? outcome) : outcome;
}

/** Say which command of the group was wrong. */
function inGroup(refusal: Refusal, index: number): Refusal {
  if (!("field" in refusal)) return refusal;
  return { ...refusal, field: ["commands", index, refusal.field].filter((part) => part !== "").join(".") };
}

const group = command({ type: oneOf("group"), commands: isList }, (design, { commands }, context) => {
  if (!commands.length || commands.length > MAX_GROUP) return invalid("commands");
  let change: Change = { design, added: [] };
  for (const [index, given] of commands.entries()) {
    const outcome = runOne(change.design, given, context);
    if (!outcome.ok) return refuse(inGroup(outcome.refusal, index));
    change = { design: outcome.value.design, added: [...change.added, ...outcome.value.added] };
  }
  return accept(change);
});

/**
 * Apply a command from the screen or the agent. The design it is given never changes: the answer is a new design, or
 * why there is none.
 */
export function apply(design: Design, given: unknown, context: Context): Outcome<Change> {
  const steps = context.types.unavailable(design.steps);
  if (steps.length) return refuse({ code: "unavailable", steps });
  return isRecord(given) && given["type"] === "group" ? group(design, given, context) : runOne(design, given, context);
}
