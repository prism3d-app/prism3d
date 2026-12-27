/** Plain data. No engine, screen or browser API belongs here. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type Units = "mm" | "in";
export type QuantityKind = "length" | "angle" | "number";
export type Maker = "person" | "agent";

export interface Parameter {
  readonly id: string;
  /** Unique, and what formulas use. */
  readonly name: string;
  readonly kind: QuantityKind;
  /** A formula. */
  readonly value: string;
  readonly note: string;
}

export interface Step {
  readonly id: string;
  readonly type: string;
  /** Says how to read `input`, together with `type`. */
  readonly version: number;
  readonly name: string;
  readonly enabled: boolean;
  readonly madeBy: Maker;
  readonly input: Readonly<Record<string, Json>>;
}

export interface BodyName {
  /** The step that made the body, and which of its bodies this is: `s_52de/1`. */
  readonly id: string;
  readonly name: string;
}

export interface Design {
  /** What the screen shows. Changing it never changes a size. */
  readonly units: Units;
  readonly parameters: readonly Parameter[];
  readonly steps: readonly Step[];
  readonly bodies: readonly BodyName[];
}

export const EMPTY_DESIGN: Design = { units: "mm", parameters: [], steps: [], bodies: [] };

/** Far above any real design. They bound the work a hostile file or a runaway agent can cause. */
export const MAX_PARAMETERS = 500;
export const MAX_STEPS = 2_000;
export const MAX_BODY_NAMES = 10_000;

type Prefix = "p" | "s";
export type NewId = (prefix: Prefix) => string;

const parameterId = /^p_[a-z0-9]{4,32}$/;
const stepId = /^s_[a-z0-9]{4,32}$/;
const bodyId = /^(s_[a-z0-9]{4,32})\/[1-9]\d{0,3}$/;

export const isParameterId = (value: unknown): value is string => typeof value === "string" && parameterId.test(value);
export const isStepId = (value: unknown): value is string => typeof value === "string" && stepId.test(value);
export const isBodyId = (value: unknown): value is string => typeof value === "string" && bodyId.test(value);

/** The step a body comes from. */
export const bodyStep = (body: string) => body.slice(0, body.indexOf("/"));

/** `crypto.randomUUID` is missing on a page opened over plain HTTP, as on many home networks. */
export function randomId(prefix: Parameters<NewId>[0]) {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `${prefix}_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
