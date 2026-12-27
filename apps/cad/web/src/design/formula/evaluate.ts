import type { QuantityKind } from "../design";
import { alike, divide, functionNamed, isKind, isReserved, multiply, plain, type Quantity, unit } from "./quantity";
import { MAX_FORMULA_LENGTH, type Token, tokenize } from "./tokens";

export type FormulaReason = "syntax" | "unknown-name" | "kind" | "cycle" | "not-finite" | "too-long";

export interface FormulaProblem {
  readonly reason: FormulaReason;
  /** Where in the text it was found. */
  readonly at: number;
}

export type Evaluated =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly problem: FormulaProblem };

export type Values = ReadonlyMap<string, Quantity>;

/** Reads and works out a formula in one pass. The first problem ends the reading and is kept. */
class Reader {
  problem: FormulaProblem | undefined;
  #next = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly end: number,
    private readonly values: Values,
  ) {}

  read() {
    const quantity = this.#sum();
    if (this.#token) this.#fail("syntax");
    return quantity;
  }

  get #token() {
    return this.tokens[this.#next];
  }

  #fail(reason: FormulaReason, at = this.#token?.at ?? this.end) {
    this.problem ??= { reason, at };
    this.#next = this.tokens.length;
    return plain(0);
  }

  #take(...signs: readonly string[]) {
    const token = this.#token;
    if (token?.type !== "sign" || !signs.includes(token.text)) return undefined;
    this.#next += 1;
    return token;
  }

  #sum(): Quantity {
    let total = this.#product();
    for (let sign = this.#take("+", "-"); sign; sign = this.#take("+", "-")) {
      const part = this.#product();
      if (!alike(total, part)) return this.#fail("kind", sign.at);
      total = { ...total, value: sign.text === "+" ? total.value + part.value : total.value - part.value };
    }
    return total;
  }

  #product(): Quantity {
    let total = this.#signed();
    for (let sign = this.#take("*", "/"); sign; sign = this.#take("*", "/")) {
      total = (sign.text === "*" ? multiply : divide)(total, this.#signed());
    }
    return total;
  }

  #signed(): Quantity {
    const sign = this.#take("-", "+");
    if (!sign) return this.#single();
    const quantity = this.#signed();
    return sign.text === "-" ? { ...quantity, value: -quantity.value } : quantity;
  }

  #single(): Quantity {
    if (this.#take("(")) return this.#closed(this.#sum());
    const token = this.#token;
    if (!token || token.type === "sign") return this.#fail("syntax");
    this.#next += 1;
    return token.type === "number" ? this.#sized(token.value) : this.#word(token.text, token.at);
  }

  #closed(quantity: Quantity) {
    return this.#take(")") ? quantity : this.#fail("syntax");
  }

  #sized(value: number) {
    const token = this.#token;
    const size = token?.type === "word" ? unit(token.text) : undefined;
    if (!size) return plain(value);
    this.#next += 1;
    return { ...size, value: value * size.value };
  }

  #word(name: string, at: number): Quantity {
    const run = functionNamed(name);
    if (!run) return this.values.get(name) ?? this.#fail(unit(name) ? "syntax" : "unknown-name", at);
    if (!this.#take("(")) return this.#fail("syntax");
    const first = this.#sum();
    const rest: Quantity[] = [];
    while (this.#take(",")) rest.push(this.#sum());
    this.#closed(first);
    return run([first, ...rest]) ?? this.#fail("kind", at);
  }
}

/** Work out a formula without a kind, for a parameter other formulas use. */
export function quantityOf(text: string, values: Values): Quantity | FormulaProblem {
  if (text.length > MAX_FORMULA_LENGTH) return { reason: "too-long", at: MAX_FORMULA_LENGTH };
  const { tokens, stoppedAt } = tokenize(text);
  if (stoppedAt !== null) return { reason: "syntax", at: stoppedAt };
  const reader = new Reader(tokens, text.length, values);
  const quantity = reader.read();
  if (reader.problem) return reader.problem;
  return Number.isFinite(quantity.value) ? quantity : { reason: "not-finite", at: 0 };
}

/** The value in millimetres, degrees or as a plain number. */
export function evaluate(text: string, kind: QuantityKind, values: Values): Evaluated {
  const quantity = quantityOf(text, values);
  if ("reason" in quantity) return { ok: false, problem: quantity };
  if (!isKind(quantity, kind)) return { ok: false, problem: { reason: "kind", at: 0 } };
  return { ok: true, value: quantity.value };
}

function names(text: string) {
  return tokenize(text).tokens.flatMap((token) => (token.type === "word" && !isReserved(token.text) ? [token] : []));
}

/** The parameters a formula uses. */
export const namesIn = (text: string): ReadonlySet<string> => new Set(names(text).map((token) => token.text));

/** The same formula after a parameter is renamed. Everything else stays as it was typed. */
export function renameIn(text: string, from: string, to: string) {
  let renamed = "";
  let kept = 0;
  for (const token of names(text)) {
    if (token.text !== from) continue;
    renamed += text.slice(kept, token.at) + to;
    kept = token.end;
  }
  return renamed + text.slice(kept);
}
