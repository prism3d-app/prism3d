const prefixes: Readonly<Record<string, string>> = {
  $: "m",
  ".KILO.": "km",
  ".DECI.": "dm",
  ".CENTI.": "cm",
  ".MILLI.": "mm",
  ".MICRO.": "µm",
  ".NANO.": "nm",
};

// Part 21 permits comments and quoted strings (with doubled apostrophes) between
// statement separators. Do not read unit-looking text inside either as an entity.
function* statements(text: string) {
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

/** Declared length units, not the units the kernel converts the geometry to.
 * Resolve context references so an inch's millimetre conversion factor is not a second source unit.
 */
export function stepLengthUnits(text: string): readonly string[] {
  const inContext = new Set<string>();
  const lengths = new Map<string, string>();
  for (const statement of statements(text)) {
    const entity = /^\s*#(\d+)\s*=\s*\(/.exec(statement);
    const id = entity?.[1];
    if (!id) continue;
    const data = statement.slice(entity[0].length);
    // Keep string values out of the entity search, but keep the conversion name for display.
    const unquoted = data.replace(/'(?:''|[^'])*'/g, "''");
    const context = /\bGLOBAL_UNIT_ASSIGNED_CONTEXT\s*\(\s*\(([^()]*)\)/.exec(unquoted);
    for (const ref of context?.[1]?.matchAll(/#(\d+)/g) ?? []) {
      if (ref[1]) inContext.add(ref[1]);
    }
    if (!/\bLENGTH_UNIT\s*\(\s*\)/.test(unquoted)) continue;
    const prefix = /\bSI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\.\s*\)/.exec(unquoted)?.[1];
    const conversion = /\bCONVERSION_BASED_UNIT\s*\(\s*'([a-z0-9 _-]{1,40})'\s*,/i.exec(data)?.[1];
    const name = prefix ? prefixes[prefix] : conversion?.trim().toLowerCase();
    // An unrecognized length unit is not evidence that another known unit is the only one.
    lengths.set(id, name || "");
  }
  const units = new Set([...inContext].flatMap((id) => lengths.get(id) ?? []));
  return units.has("") ? [] : [...units];
}
