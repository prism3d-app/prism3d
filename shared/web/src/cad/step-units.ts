import { stepStatements } from "./step-text";

const prefixes: Readonly<Record<string, string>> = {
  $: "m",
  ".KILO.": "km",
  ".DECI.": "dm",
  ".CENTI.": "cm",
  ".MILLI.": "mm",
  ".MICRO.": "µm",
  ".NANO.": "nm",
};

function lengthContexts(text: string) {
  const inContext = new Set<string>();
  const lengths = new Map<string, string>();
  for (const statement of stepStatements(text)) {
    const entity = /^\s*#(\d+)\s*=\s*\(/.exec(statement);
    const id = entity?.[1];
    if (!id) continue;
    const data = statement.slice(entity[0].length);
    // Keep string values out of the entity search, but keep the conversion name for display.
    const unquoted = data.replace(/'(?:''|[^'])*'/g, "''");
    addContext(inContext, unquoted);
    if (!/\bLENGTH_UNIT\s*\(\s*\)/.test(unquoted)) continue;
    // An unrecognized length unit is not evidence that another known unit is the only one.
    lengths.set(id, unitName(data, unquoted));
  }
  return { inContext, lengths };
}

function addContext(inContext: Set<string>, unquoted: string) {
  const context = /\bGLOBAL_UNIT_ASSIGNED_CONTEXT\s*\(\s*\(([^()]*)\)/.exec(unquoted)?.[1];
  if (!context) return;
  for (const [ref] of context.matchAll(/#\d+/g)) inContext.add(ref.slice(1));
}

function unitName(data: string, unquoted: string) {
  const prefix = /\bSI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\.\s*\)/.exec(unquoted)?.[1];
  if (prefix) return prefixes[prefix] ?? "";
  const conversion = /\bCONVERSION_BASED_UNIT\s*\(\s*'([a-z0-9 _-]{1,40})'\s*,/i.exec(data)?.[1];
  return conversion?.trim().toLowerCase() ?? "";
}

/** Declared length units, not the units the kernel converts the geometry to.
 * Resolve context references so an inch's millimetre conversion factor is not a second source unit.
 */
export function stepLengthUnits(text: string): readonly string[] {
  const { inContext, lengths } = lengthContexts(text);
  const units = new Set([...inContext].flatMap((id) => lengths.get(id) ?? []));
  return units.has("") ? [] : [...units];
}
