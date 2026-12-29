import type { BuildStep } from "./build/build-step";
import { extrudeStep } from "./build/extrude";
import { StepTypes } from "./design/step-types";
import { rectangleStep } from "./sketch/rectangle";
import { sketchStep } from "./sketch/sketch";

/** The steps this version of CAD has. Each modeling feature adds its own. */
export const STEP_TYPES = new StepTypes<BuildStep>([rectangleStep, sketchStep, extrudeStep]);
