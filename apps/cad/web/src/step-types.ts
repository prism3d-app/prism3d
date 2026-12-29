import type { BuildStep } from "./build/build-step";
import { extrusionSteps } from "./build/extrude";
import { StepTypes } from "./design/step-types";
import { rectangleStep } from "./sketch/rectangle";
import { connectedSketchStep, originSketchStep, sketchStep } from "./sketch/sketch";
import { importStep } from "./step/import-step";

/** The steps this version of CAD has. Each modeling feature adds its own. */
export const STEP_TYPES = new StepTypes<BuildStep>([
  rectangleStep,
  originSketchStep,
  sketchStep,
  connectedSketchStep,
  ...extrusionSteps,
  importStep,
]);
