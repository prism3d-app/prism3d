import { isList, isRecord, oneOf } from "@prism3d/shared/cad/shape";
import { type Change, type Context, changed, command, type Run } from "./change";
import { badFormula } from "./checks";
import type { Design, Json, QuantityKind, Units } from "./design";
import { parameterCommands } from "./parameter-commands";
import { accept, invalid, type Outcome, refuse } from "./refusal";
import { stepCommands } from "./step-commands";

/**
 * The only ways to change a design. The screen and the agent send the same ones. `id` lets later commands of a group
 * name what this one adds. `before` places it, and leaving it out means last.
 */
export type SingleCommand =
  | {
      readonly type: "parameter.add";
      readonly id?: string;
      readonly name: string;
      readonly kind: QuantityKind;
      readonly value: string;
      readonly note?: string;
      readonly before?: string;
    }
  | {
      readonly type: "parameter.change";
      readonly parameter: string;
      readonly name?: string;
      readonly kind?: QuantityKind;
      readonly value?: string;
      readonly note?: string;
    }
  | { readonly type: "parameter.move"; readonly parameter: string; readonly before?: string }
  | { readonly type: "parameter.remove"; readonly parameter: string }
  | {
      readonly type: "step.add";
      readonly id?: string;
      readonly step: string;
      readonly name: string;
      readonly input: Readonly<Record<string, Json>>;
      readonly before?: string;
    }
  | {
      readonly type: "step.change";
      readonly step: string;
      readonly name?: string;
      readonly enabled?: boolean;
      /** Replaces the whole input. */
      readonly input?: Readonly<Record<string, Json>>;
      /** An explicit forward version change of the same step type, with a complete replacement input. */
      readonly version?: number;
      readonly allowBroken?: boolean;
    }
  | { readonly type: "step.move"; readonly step: string; readonly before?: string; readonly allowBroken?: boolean }
  | { readonly type: "step.remove"; readonly step: string; readonly allowBroken?: boolean }
  | { readonly type: "body.rename"; readonly body: string; readonly name: string }
  | { readonly type: "design.units"; readonly units: Units };

/** All of the commands, or none. */
export interface GroupCommand {
  readonly type: "group";
  readonly commands: readonly SingleCommand[];
}

export type Command = SingleCommand | GroupCommand;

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
  // The design had no circle before, so a new one goes through what this command changed.
  const elsewhere = problem.reason === "cycle" || own.includes(place.parameter) ? {} : { parameter: place.parameter };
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

const group = command({ type: oneOf("group"), commands: isList }, (design, { commands }, context) => {
  if (!commands.length || commands.length > MAX_GROUP) return invalid("commands");
  let change: Change = { design, added: [] };
  for (const [index, given] of commands.entries()) {
    const outcome = runOne(change.design, given, context);
    if (!outcome.ok) return refuse({ ...outcome.refusal, command: index });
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
