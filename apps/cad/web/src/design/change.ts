import { type Check, readShape } from "@prism3d/shared/cad/shape";
import type { Design, Maker, NewId } from "./design";
import { accept, invalid, type Outcome, refuse } from "./refusal";
import type { StepTypes } from "./step-types";

export interface Context {
  readonly types: StepTypes;
  /** Who sent the command. The session knows; a command cannot say. */
  readonly by: Maker;
  readonly newId: NewId;
}

export interface Change {
  readonly design: Design;
  /** The parameters and steps it added, in order. */
  readonly added: readonly string[];
}

export type Run = (design: Design, command: unknown, context: Context) => Outcome<Change>;

/** A command with its fields checked before it runs. */
export function command<S extends Readonly<Record<string, Check<unknown>>>>(
  shape: S,
  run: (
    design: Design,
    command: Extract<ReturnType<typeof readShape<S>>, { ok: true }>["value"],
    context: Context,
  ) => Outcome<Change>,
): Run {
  return (design, given, context) => {
    const read = readShape(given, shape);
    return read.ok ? run(design, read.value, context) : invalid(read.field);
  };
}

export const changed = (design: Design, ...added: readonly string[]) => accept({ design, added });

interface Identified {
  readonly id: string;
}

export const replace = <T extends Identified>(items: readonly T[], item: T) =>
  items.map((other) => (other.id === item.id ? item : other));

export const without = <T extends Identified>(items: readonly T[], id: string) =>
  items.filter((item) => item.id !== id);

/** The list with the item put before another, or last. */
export function placed<T extends Identified>(items: readonly T[], item: T, before: string | undefined): Outcome<T[]> {
  const others = without(items, item.id);
  if (before === undefined) return accept([...others, item]);
  const index = others.findIndex(({ id }) => id === before);
  return index < 0 ? refuse({ code: "not-found", field: "before" }) : accept(others.toSpliced(index, 0, item));
}
