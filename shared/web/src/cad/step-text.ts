// A REFERENCE section can point outside this exchange file. The same word in an authored
// part name or a comment isn't a section. STEP escapes a quote by doubling it.
function hasReferences(text: string) {
  const token = /'|\/\*|\bREFERENCE\b/gi;
  for (let found = token.exec(text); found; found = token.exec(text)) {
    const delimiter = found[0];
    if (delimiter.length > 2) return true;
    const end = delimiter === "'" ? "'" : "*/";
    const at = text.indexOf(end, token.lastIndex);
    if (at < 0) return true;
    token.lastIndex = at + end.length;
  }
  return false;
}

function decode(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function exchange(text: string) {
  let body = text.trimStart();
  while (body.startsWith("/*")) {
    const end = body.indexOf("*/", 2);
    if (end < 0) return null;
    body = body.slice(end + 2).trimStart();
  }
  const header = /^ISO-10303-21\s*;/.exec(body);
  if (!header) return null;
  let end = body.length;
  while (end > 0 && /[\s\0]/.test(body.charAt(end - 1))) end--;
  if (!body.endsWith("END-ISO-10303-21;", end)) return null;
  return `ISO-10303-21;${body.slice(header[0].length, end)}`;
}

export function stepText(source: Uint8Array): string | { readonly status: "damaged" | "unsafe" } {
  const text = exchange(decode(source));
  if (!text) return { status: "damaged" };
  if (text.includes("\0") || hasReferences(text)) return { status: "unsafe" };
  return text;
}
