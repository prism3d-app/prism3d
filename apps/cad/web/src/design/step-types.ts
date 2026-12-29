import type { Step } from "./design";
import { type Fields, type Input, type Leaf, leaves, readInput } from "./fields";

export interface StepType {
  readonly type: string;
  readonly version: number;
  readonly fields: Fields;
  /** Extra rules involving more than one field, after the individual fields were read. */
  readonly invalidField?: ((input: Input) => string | undefined) | undefined;
}

export function readStepInput(type: StepType, given: unknown): ReturnType<typeof readInput> {
  const input = readInput(type.fields, given);
  if (!input.ok) return input;
  const field = type.invalidField?.(input.value);
  return field === undefined ? input : { ok: false, field: `input.${field}` };
}

/** The steps this page can run. A plugin's types join the built-in ones. */
export class StepTypes<T extends StepType = StepType> {
  readonly #types = new Map<string, Map<number, T>>();

  constructor(types: readonly T[]) {
    for (const type of types) {
      const versions = this.#types.get(type.type) ?? new Map<number, T>();
      if (versions.has(type.version)) throw new Error(`Step type ${type.type} ${type.version} is listed twice`);
      this.#types.set(type.type, versions.set(type.version, type));
    }
  }

  find({ type, version }: Pick<Step, "type" | "version">) {
    return this.#types.get(type)?.get(version);
  }

  /** What a new step uses. */
  latest(type: string) {
    const versions = this.#types.get(type);
    return versions?.get(Math.max(...versions.keys()));
  }

  leaves(step: Step): readonly Leaf[] {
    const type = this.find(step);
    return type ? [...leaves(type.fields, step.input)] : [];
  }

  /** Steps whose plugin is missing or whose version is newer. Their design can be viewed but not changed. */
  unavailable(steps: readonly Step[]) {
    return steps.filter((step) => !this.find(step)).map(({ id }) => id);
  }
}
