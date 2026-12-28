import { dot, type Geometry, type Vector } from "./geometry";

/** Keep points where dot(normal, world position) <= offset. The normal need not be unit length. */
export type ClipPlane = { readonly normal: Vector; readonly offset: number };

/** An immutable rendering snapshot, independent of the model and camera. */
export type ViewAppearance = {
  readonly clip?: ClipPlane;
  /** Immutable indexed world-space meshes. They draw opaque and are not clipped by the plane. */
  readonly caps?: readonly Geometry[];
  readonly seeThrough?: boolean;
};

export const NO_APPEARANCE: ViewAppearance = {};

export type Section = readonly [...Vector, offset: number];
export const NO_SECTION: Section = [0, 0, 0, 0];

/** The shaders use positions relative to the camera target, not global coordinates. */
export function sectionAt(plane: ClipPlane | undefined, target: Vector): Section {
  if (!plane) return NO_SECTION;
  return [...plane.normal, plane.offset - dot(plane.normal, target)];
}

// An all-zero plane keeps everything, including points on the plane.
export const SECTION_GLSL = `
uniform vec4 section;
float sectionDistance(vec3 position) {
  return dot(section.xyz, position) - section.w;
}`;
