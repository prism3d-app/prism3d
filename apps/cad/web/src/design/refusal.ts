import type { FormulaReason } from "./formula/evaluate";

type Reason =
  /** The design has moved on since the sender looked. */
  | { readonly code: "changed"; readonly state: number }
  /** `field` is where the command is wrong. Empty means the command as a whole. */
  | { readonly code: "invalid"; readonly field: string }
  /** `parameter` or `step` is set when the change breaks a formula somewhere else, and `field` is then a field there. */
  | {
      readonly code: "formula";
      readonly field: string;
      readonly reason: FormulaReason;
      readonly at: number;
      readonly parameter?: string;
      readonly step?: string;
    }
  | { readonly code: "not-found"; readonly field: string }
  /** The field uses something that a later step makes, or one that is turned off. */
  | { readonly code: "order"; readonly field: string; readonly step: string }
  | { readonly code: "in-use"; readonly steps: readonly string[]; readonly parameters: readonly string[] }
  | { readonly code: "too-large" }
  | { readonly code: "unavailable"; readonly steps: readonly string[] };

/** Why a command changed nothing. Screens choose their own words for it. */
export type Refusal = Reason & {
  /** Which command of a group was refused, counted from 0. */
  readonly command?: number;
};

export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly refusal: Refusal };

export const accept = <T>(value: T): Outcome<T> => ({ ok: true, value });
export const refuse = (refusal: Refusal): Outcome<never> => ({ ok: false, refusal });
export const invalid = (field: string) => refuse({ code: "invalid", field });
