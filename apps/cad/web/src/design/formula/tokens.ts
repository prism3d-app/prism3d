export type Token = { readonly at: number; readonly end: number } & (
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "word"; readonly text: string }
  | { readonly type: "sign"; readonly text: string }
);

/** Longer than a person would write. It also bounds how deep brackets can nest. */
export const MAX_FORMULA_LENGTH = 500;

const word = "[\\p{L}_][\\p{L}\\p{M}\\p{N}_]*";
const spaces = /\s*/uy;
const token = new RegExp(`(?<number>\\d+(?:\\.\\d*)?|\\.\\d+)|(?<word>${word})|(?<sign>[-+*/(),])`, "uy");
const wholeWord = new RegExp(`^${word}$`, "u");

export const isWord = (text: string) => wholeWord.test(text);

function skipSpaces(text: string, at: number) {
  spaces.lastIndex = at;
  spaces.exec(text);
  return spaces.lastIndex;
}

function next(text: string, at: number): Token | undefined {
  token.lastIndex = at;
  const groups = token.exec(text)?.groups;
  if (!groups) return undefined;
  const place = { at, end: token.lastIndex };
  if (groups["number"] !== undefined) return { ...place, type: "number", value: Number(groups["number"]) };
  if (groups["word"] !== undefined) return { ...place, type: "word", text: groups["word"] };
  return { ...place, type: "sign", text: groups["sign"] ?? "" };
}

/** The tokens, or where the text stops making sense. */
export function tokenize(text: string): { readonly tokens: readonly Token[]; readonly stoppedAt: number | null } {
  const tokens: Token[] = [];
  let at = skipSpaces(text, 0);
  while (at < text.length) {
    const found = next(text, at);
    if (!found) return { tokens, stoppedAt: at };
    tokens.push(found);
    at = skipSpaces(text, found.end);
  }
  return { tokens, stoppedAt: null };
}
