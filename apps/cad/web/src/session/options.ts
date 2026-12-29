import type { BuildStep } from "../build/build-step";
import type { Design, NewId } from "../design/design";
import type { StepTypes } from "../design/step-types";
import type { Engine } from "../engine/engine";
import type { Files } from "../package/package";

export interface SessionOptions {
  readonly design: Design;
  readonly files?: Files | undefined;
  readonly number?: number | undefined;
  readonly types: StepTypes<BuildStep>;
  readonly newId: NewId;
  readonly start: () => Promise<Engine>;
  /** Hears of each step before it is built. */
  readonly onStep?: (step: string) => void;
  /** For the log. The snapshot says what the person needs to know. */
  readonly onFault: (error: unknown) => void;
}
