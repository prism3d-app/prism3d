import type { Overrides } from "../open/plate-input";
import type { SupportProjection } from "../profiles/routing";

interface Resolved {
  readonly settings: { readonly process: Overrides["process"] };
}

function supportRoute(value: unknown, { edits }: SupportProjection) {
  if (value === 0 || value === undefined) return true;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
  return value > 0 && value <= edits.materials.length && !edits.unassigned?.includes(value - 1);
}

function valid(result: Resolved, routing: SupportProjection) {
  const { process } = result.settings;
  const { body, contact } = routing.keys;
  return supportRoute(process[body], routing) && supportRoute(process[contact], routing);
}

/** The SDK, not the picker, resolves whether support is active. Dormant choices
 * remain editable but never force support on or enter a disabled native field. */
export async function validateRoutes<T extends Resolved>(
  validate: (overrides: Overrides) => Promise<T>,
  overrides: Overrides,
  routing?: SupportProjection,
) {
  const initial = await validate(overrides);
  if (!routing) return initial;
  const { keys, edits } = routing;
  const enabled = initial.settings.process[keys.enabled];
  if (enabled === false) return initial;
  if (enabled !== true) return;
  const process = { ...overrides.process };
  if (edits.supports?.body != null) process[keys.body] = edits.supports.body + 1;
  if (edits.supports?.contact != null) process[keys.contact] = edits.supports.contact + 1;
  const final = edits.supports ? await validate({ ...overrides, process }) : initial;
  return valid(final, routing) ? final : undefined;
}
