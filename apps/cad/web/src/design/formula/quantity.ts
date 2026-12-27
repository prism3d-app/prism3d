import type { QuantityKind } from "../design";

/** A value in millimetres and degrees, with the power of each: an area has `length` 2. */
export interface Quantity {
  readonly value: number;
  readonly length: number;
  readonly angle: number;
}

export const plain = (value: number): Quantity => ({ value, length: 0, angle: 0 });

const units: Readonly<Record<string, Quantity>> = {
  mm: { value: 1, length: 1, angle: 0 },
  cm: { value: 10, length: 1, angle: 0 },
  in: { value: 25.4, length: 1, angle: 0 },
  deg: { value: 1, length: 0, angle: 1 },
};

const powers: Readonly<Record<QuantityKind, Pick<Quantity, "length" | "angle">>> = {
  length: { length: 1, angle: 0 },
  angle: { length: 0, angle: 1 },
  number: { length: 0, angle: 0 },
};

export const unit = (name: string) => (Object.hasOwn(units, name) ? units[name] : undefined);

type Powers = Pick<Quantity, "length" | "angle">;
export const alike = (a: Powers, b: Powers) => a.length === b.length && a.angle === b.angle;
export const isKind = (quantity: Quantity, kind: QuantityKind) => alike(quantity, powers[kind]);

export const multiply = (a: Quantity, b: Quantity): Quantity => ({
  value: a.value * b.value,
  length: a.length + b.length,
  angle: a.angle + b.angle,
});

export const divide = (a: Quantity, b: Quantity): Quantity => ({
  value: a.value / b.value,
  length: a.length - b.length,
  angle: a.angle - b.angle,
});

/** Undefined when the values given do not suit the function. */
type Run = (values: readonly [Quantity, ...Quantity[]]) => Quantity | undefined;

const one =
  (run: (value: Quantity) => Quantity | undefined): Run =>
  ([value, ...rest]) =>
    rest.length ? undefined : run(value);

const ofNumber = (run: (value: number) => number) =>
  one((quantity) => (isKind(quantity, "number") ? plain(run(quantity.value)) : undefined));

const ofAngle = (run: (radians: number) => number) =>
  one((quantity) => (isKind(quantity, "angle") ? plain(run((quantity.value * Math.PI) / 180)) : undefined));

const ofMany =
  (run: (...values: readonly number[]) => number): Run =>
  (values) =>
    values.every((value) => alike(value, values[0]))
      ? { ...values[0], value: run(...values.map(({ value }) => value)) }
      : undefined;

/** A root of an area is a length. Half a power has no meaning here. */
const squareRoot = one(({ value, length, angle }) =>
  length % 2 || angle % 2 ? undefined : { value: Math.sqrt(value), length: length / 2, angle: angle / 2 },
);

/** Rounding takes a plain number, because a rounded length would depend on the unit. */
const functions: Readonly<Record<string, Run>> = {
  min: ofMany(Math.min),
  max: ofMany(Math.max),
  abs: one((quantity) => ({ ...quantity, value: Math.abs(quantity.value) })),
  round: ofNumber(Math.round),
  floor: ofNumber(Math.floor),
  ceil: ofNumber(Math.ceil),
  sqrt: squareRoot,
  sin: ofAngle(Math.sin),
  cos: ofAngle(Math.cos),
  tan: ofAngle(Math.tan),
};

export const functionNamed = (name: string) => (Object.hasOwn(functions, name) ? functions[name] : undefined);

/** Words a parameter cannot be called. */
export const isReserved = (name: string) => unit(name) !== undefined || functionNamed(name) !== undefined;
