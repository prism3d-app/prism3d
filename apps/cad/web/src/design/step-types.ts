import type { Step } from "./design";
import type { Fields, Leaf } from "./fields";
import { leaves } from "./fields";

export interface StepType {
  readonly type: string;
  readonly version: number;
  readonly fields: Fields;
}

/** The steps this page can run. A plugin's types join the built-in ones. */
export class StepTypes {
  readonly #types = new Map<string, Map<number, StepType>>();

  constructor(types: readonly StepType[]) {
    for (const type of types) {
      const versions = this.#types.get(type.type) ?? new Map<number, StepType>();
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
