export type Words = ReadonlyMap<string, number>;
export interface Block {
  readonly code: string;
  readonly words: Words;
}

export const POSITION_UNKNOWN = new Set(["G28", "M18", "M84"]);

export function commandText(line: string) {
  const comment = line.indexOf(";");
  return (comment === -1 ? line : line.slice(0, comment)).trimEnd();
}

// Printer exports in this subset use one explicit command per block and decimal words.
// Uppercase E is an axis, never an exponent. Do not silently strip framing, macros or extra commands.
const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

function wordValue(suffix: string, axisFlag: boolean) {
  if (axisFlag && !suffix) return 0;
  if (!decimal.test(suffix)) return;
  const number = Number(suffix);
  return Number.isFinite(number) ? number : undefined;
}

export function readBlock(line: string): Block | "toolpath-invalid" | "toolpath-unsupported" {
  const [head, ...tail] = line.toUpperCase().split(/[ \t]+/);
  const match = /^([GM])0*([0-9]+)$/.exec(head ?? "");
  if (!match) return "toolpath-unsupported";
  const code = `${match[1]}${match[2]}`;
  const words = new Map<string, number>();
  for (const word of tail) {
    const letter = word.charAt(0);
    if (!/^[A-Z]$/.test(letter) || words.has(letter)) return "toolpath-invalid";
    const value = wordValue(word.slice(1), POSITION_UNKNOWN.has(code) && "XYZ".includes(letter));
    if (value === undefined) return "toolpath-invalid";
    words.set(letter, value);
  }
  return { code, words };
}

export function only(words: Words, letters: string) {
  for (const letter of words.keys()) if (!letters.includes(letter)) return false;
  return true;
}
