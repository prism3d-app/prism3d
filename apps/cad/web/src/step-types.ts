import type { BuildStep } from "./build/build-step";
import { extrusionSteps } from "./build/extrude";
import { revolveStep } from "./build/revolve";
import { StepTypes } from "./design/step-types";
import { rectangleStep } from "./sketch/rectangle";
import { sketchSteps } from "./sketch/sketch-steps";
import { importStep } from "./step/import-step";

/** The steps this version of CAD has. Each modeling feature adds its own. */
export const STEP_TYPES = new StepTypes<BuildStep>([
  rectangleStep,
  ...sketchSteps,
  ...extrusionSteps,
  revolveStep,
  importStep,
]);
