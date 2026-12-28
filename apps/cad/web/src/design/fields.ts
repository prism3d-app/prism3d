import { isRecord } from "@prism3d/shared/cad/shape";
import type { Json, QuantityKind } from "./design";
import { MAX_FORMULA_LENGTH } from "./formula/tokens";
import { type Reference, readReference } from "./references";

/** What a step's input may hold. A step type describes its input with these, so that every type is checked alike. */
export type Field = { readonly optional?: true } & (
  | { readonly kind: "formula"; readonly of: QuantityKind }
  | { readonly kind: "reference"; readonly to: readonly Reference["kind"][] }
  | { readonly kind: "choice"; readonly from: readonly string[] }
  | { readonly kind: "flag" }
  | { readonly kind: "list"; readonly of: Field; readonly min: number; readonly max: number }
  | { readonly kind: "group"; readonly fields: Fields }
);
export type Fields = Readonly<Record<string, Field>>;
export type Input = Readonly<Record<string, Json>>;

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly field: string };

/** Something in an input that depends on another part of the design. */
export type Leaf =
  | { readonly kind: "formula"; readonly of: QuantityKind; readonly text: string; readonly field: string }
  | { readonly kind: "reference"; readonly reference: Reference; readonly field: string };

/** A reference that was read has only the fields that were given, so each is JSON. */
const jsonOf = (reference: Reference) => ({ ...reference }) as { readonly [key: string]: Json };

/** The value to keep, or undefined when it does not fit. */
function readSingle(field: Exclude<Field, { kind: "list" | "group" }>, value: unknown): Json | undefined {
  switch (field.kind) {
    case "formula":
      return typeof value === "string" && value.length <= MAX_FORMULA_LENGTH ? value : undefined;
    case "reference": {
      const reference = readReference(value);
      return reference && field.to.includes(reference.kind) ? jsonOf(reference) : undefined;
    }
    case "choice":
      return typeof value === "string" && field.from.includes(value) ? value : undefined;
    case "flag":
      return typeof value === "boolean" ? value : undefined;
    default:
      return field satisfies never;
  }
}

function readList(field: Extract<Field, { kind: "list" }>, value: unknown, at: string): Read<Json> {
  if (!Array.isArray(value) || value.length < field.min || value.length > field.max) return { ok: false, field: at };
  const items: Json[] = [];
  for (const [index, item] of value.entries()) {
    const read = readField(field.of, item, `${at}.${index}`);
    if (!read.ok) return read;
    items.push(read.value);
  }
  return { ok: true, value: items };
}

function readField(field: Field, value: unknown, at: string): Read<Json> {
  if (field.kind === "list") return readList(field, value, at);
  if (field.kind === "group") return readInput(field.fields, value, at);
  const single = readSingle(field, value);
  return single === undefined ? { ok: false, field: at } : { ok: true, value: single };
}

/** A new input with only known fields, always in the same order, or the first field that does not fit. */
export function readInput(fields: Fields, value: unknown, at = "input"): Read<Input> {
  if (!isRecord(value)) return { ok: false, field: at };
  const unknownField = Object.keys(value).find((key) => !Object.hasOwn(fields, key));
  if (unknownField !== undefined) return { ok: false, field: `${at}.${unknownField}` };
  const input: Record<string, Json> = {};
  for (const [name, field] of Object.entries(fields)) {
    if (field.optional && value[name] === undefined) continue;
    const read = readField(field, value[name], `${at}.${name}`);
    if (!read.ok) return read;
    input[name] = read.value;
  }
  return { ok: true, value: input };
}

function* within(field: Field, value: Json, at: string): Generator<Leaf> {
  if (field.kind === "formula" && typeof value === "string") yield { ...field, text: value, field: at };
  else if (field.kind === "reference") {
    const reference = readReference(value);
    if (reference) yield { kind: "reference", reference, field: at };
  } else if (field.kind === "group" && isRecord(value)) yield* leaves(field.fields, value, at);
  else if (field.kind === "list" && Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* within(field.of, item, `${at}.${index}`);
  }
}

/** Every formula and reference in an input that was read with the same fields. */
export function* leaves(fields: Fields, input: Input, at = "input"): Generator<Leaf> {
  for (const [name, field] of Object.entries(fields)) {
    const value = input[name];
    if (value !== undefined) yield* within(field, value, `${at}.${name}`);
  }
}

type Rewrite = (formula: string, of: QuantityKind) => string | number;

function rewriteField(field: Field, value: Json, rewrite: Rewrite): Json {
  if (field.kind === "formula" && typeof value === "string") return rewrite(value, field.of);
  if (field.kind === "group" && isRecord(value)) return rewriteFormulas(field.fields, value, rewrite);
  if (field.kind === "list" && Array.isArray(value)) return value.map((item) => rewriteField(field.of, item, rewrite));
  return value;
}

/** The same input with each formula replaced, by another or by what it comes to. */
export function rewriteFormulas(fields: Fields, input: Input, rewrite: Rewrite): Input {
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => {
      const field = fields[name];
      return [name, field ? rewriteField(field, value, rewrite) : value];
    }),
  );
}
