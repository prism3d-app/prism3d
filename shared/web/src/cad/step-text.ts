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

// Part 21 permits comments and quoted strings (with doubled apostrophes) between
// statement separators. Do not read unit- or header-looking text inside either.
export function* stepStatements(text: string) {
  const delimiters = /\/\*|'|;/g;
  let start = 0;
  let beforeComment = "";
  for (let token = delimiters.exec(text); token; token = delimiters.exec(text)) {
    if (token[0] === ";") {
      yield beforeComment + text.slice(start, token.index);
      start = delimiters.lastIndex;
      beforeComment = "";
      continue;
    }
    const close = token[0] === "'" ? "'" : "*/";
    const end = text.indexOf(close, delimiters.lastIndex);
    if (end < 0) return;
    delimiters.lastIndex = end + close.length;
    if (close === "*/") {
      beforeComment += `${text.slice(start, token.index)} `;
      start = delimiters.lastIndex;
    }
  }
}

/** Read only a bounded header. FILE_NAME's third field is the author list. */
export function stepAuthors(source: Uint8Array): string | undefined {
  const quoted = "'(?:''|[^'])*'";
  const authors = `(${quoted}(?:\\s*,\\s*${quoted})*)?`;
  const header = new RegExp(
    `^\\s*FILE_NAME\\s*\\(\\s*${quoted}\\s*,\\s*${quoted}\\s*,\\s*\\(\\s*${authors}\\s*\\)\\s*,`,
    "i",
  );
  for (const statement of stepStatements(decode(source.subarray(0, 8192)))) {
    if (/^\s*(ENDSEC|DATA)\b/i.test(statement)) break;
    if (!/^\s*FILE_NAME\b/i.test(statement)) continue;
    const names = header.exec(statement)?.[1];
    const author = names
      ?.match(new RegExp(quoted, "g"))
      ?.map((name) => name.slice(1, -1).replaceAll("''", "'").trim())
      .filter(Boolean)
      .join(", ");
    if (author && author.length <= 4096 && !author.includes("\\") && !Array.from(author).some((c) => c < " "))
      return author;
    break;
  }
  return undefined;
}
