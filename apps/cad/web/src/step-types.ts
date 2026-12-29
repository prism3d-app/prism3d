import type { BuildStep } from "./build/build-step";
import { extrudeStep, targetExtrusionStep } from "./build/extrude";
import { StepTypes } from "./design/step-types";
import { rectangleStep } from "./sketch/rectangle";
import { originSketchStep, sketchStep } from "./sketch/sketch";
import { importStep } from "./step/import-step";

/** The steps this version of CAD has. Each modeling feature adds its own. */
export const STEP_TYPES = new StepTypes<BuildStep>([
  rectangleStep,
  originSketchStep,
  sketchStep,
  extrudeStep,
  targetExtrusionStep,
  importStep,
]);
