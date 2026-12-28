/** Checks for data from outside: a file, or a command an agent wrote. */
export type Check<T> = (value: unknown) => value is T;
type Shape = Readonly<Record<string, Check<unknown>>>;
type Values<S extends Shape> = { readonly [K in keyof S]: S[K] extends Check<infer T> ? T : never };
type Read<S extends Shape> =
  | { readonly ok: true; readonly value: Values<S> }
  | { readonly ok: false; readonly field: string };

export const FORMAT = "prism3d.design";
export const VERSION = 1;
export const MAX_BODY_NAMES = 10_000;
const MAX_NAME_LENGTH = 100;
const MAX_NOTE_LENGTH = 1_000;
const controls = /\p{Cc}/u;
const bodyId = /^(s_[a-z0-9]{4,32})\/[1-9]\d{0,3}$/;
export const isBodyId = (value: unknown): value is string => typeof value === "string" && bodyId.test(value);

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const isFlag: Check<boolean> = (value) => typeof value === "boolean";
export const isList: Check<readonly unknown[]> = (value) => Array.isArray(value);
export const isGiven: Check<unknown> = (value): value is unknown => value !== undefined;
export const isText: Check<string> = (value) => typeof value === "string";
export const isNote = (value: unknown): value is string => isText(value) && value.length <= MAX_NOTE_LENGTH;
export const isVersion = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** What a person calls something. */
export const isLabel = (value: unknown): value is string =>
  isText(value) &&
  value.length > 0 &&
  value.length <= MAX_NAME_LENGTH &&
  value.trim() === value &&
  !controls.test(value);

export const bodyShape = { id: isBodyId, name: isLabel };

export function oneOf<T extends string>(...choices: readonly T[]): Check<T> {
  return (value): value is T => choices.some((choice) => choice === value);
}

export function optional<T>(check: Check<T>): Check<T | undefined> {
  return (value): value is T | undefined => value === undefined || check(value);
}

/**
 * Every field must be known and fit. Otherwise the first field that does not is named. The copy has its fields in the
 * order of the shape, so that the same data is always saved the same way.
 */
export function readShape<S extends Shape>(value: unknown, shape: S): Read<S> {
  if (!isRecord(value)) return { ok: false, field: "" };
  const unknownField = Object.keys(value).find((key) => !Object.hasOwn(shape, key));
  if (unknownField !== undefined) return { ok: false, field: unknownField };
  const read: Record<string, unknown> = {};
  for (const [field, check] of Object.entries(shape)) {
    const given = Object.hasOwn(value, field) ? value[field] : undefined;
    if (!check(given)) return { ok: false, field };
    if (given !== undefined) read[field] = given;
  }
  // Each field was just checked by the function its type comes from.
  return { ok: true, value: read as Values<S> };
}
