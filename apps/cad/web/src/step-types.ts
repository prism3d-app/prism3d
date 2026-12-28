import type { BuildStep } from "./build/build-step";
import { StepTypes } from "./design/step-types";

/** The steps this version of CAD has. Each modeling feature adds its own. */
export const STEP_TYPES = new StepTypes<BuildStep>([]);
