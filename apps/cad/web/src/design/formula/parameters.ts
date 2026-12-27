import type { Parameter } from "../design";
import { type FormulaProblem, namesIn, quantityOf, type Values } from "./evaluate";
import { isKind, isReserved, type Quantity } from "./quantity";
import { isWord } from "./tokens";

export type ParameterValues =
  | { readonly ok: true; readonly values: Values }
  | { readonly ok: false; readonly parameter: string; readonly problem: FormulaProblem };

export const MAX_PARAMETER_NAME_LENGTH = 60;

/** A formula can use it: one word that is not a unit or a function. */
export const isParameterName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_PARAMETER_NAME_LENGTH &&
  value.normalize("NFC") === value &&
  isWord(value) &&
  !isReserved(value);

/** `Wall` and `wall` are too easy to confuse to be two parameters. */
export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function worthOf({ kind, value }: Parameter, values: Values): Quantity | FormulaProblem {
  const quantity = quantityOf(value, values);
  return "reason" in quantity || isKind(quantity, kind) ? quantity : { reason: "kind", at: 0 };
}

/** Follow what a parameter waits for until one comes round again. The first may only use the circle, not be in it. */
function inCircle(first: Parameter, waiting: ReadonlyMap<Parameter, ReadonlySet<string>>) {
  const named = new Map([...waiting.keys()].map((parameter) => [parameter.name, parameter]));
  const seen = new Set<Parameter>();
  let at = first;
  while (!seen.has(at)) {
    seen.add(at);
    const [name = at.name] = waiting.get(at) ?? [];
    at = named.get(name) ?? at;
  }
  return at;
}

/**
 * Work out every parameter, each after the ones it uses. Goes around rather than calling itself, so that a long chain
 * in a hostile file cannot exhaust the stack.
 */
export function parameterValues(parameters: readonly Parameter[]): ParameterValues {
  const values = new Map<string, Quantity>();
  const known = new Set(parameters.map(({ name }) => name));
  const waiting = new Map(
    parameters.map((parameter) => [
      parameter,
      new Set([...namesIn(parameter.value)].filter((name) => known.has(name))),
    ]),
  );
  const users = new Map<string, Parameter[]>();
  for (const [parameter, uses] of waiting) {
    for (const name of uses) users.set(name, [...(users.get(name) ?? []), parameter]);
  }
  const ready = parameters.filter((parameter) => !waiting.get(parameter)?.size);
  for (const parameter of ready) {
    const quantity = worthOf(parameter, values);
    if ("reason" in quantity) return { ok: false, parameter: parameter.id, problem: quantity };
    values.set(parameter.name, quantity);
    for (const user of users.get(parameter.name) ?? []) {
      const uses = waiting.get(user);
      uses?.delete(parameter.name);
      if (!uses?.size) ready.push(user);
    }
  }
  const stuck = parameters.find(({ name }) => !values.has(name));
  if (!stuck) return { ok: true, values };
  return { ok: false, parameter: inCircle(stuck, waiting).id, problem: { reason: "cycle", at: 0 } };
}
