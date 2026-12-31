import type { Session } from "@prism3d/shared/runtime";

export const capabilities = [
  { id: "solid", label: "Solid shapes" },
  { id: "combine", label: "Combining shapes" },
  { id: "sketch", label: "Sketch rules" },
] as const;
export type Capability = (typeof capabilities)[number]["id"];

/** The trusted catalog supplies the exact build. Labels and versions never grant execution. */
export interface EngineChoice {
  readonly build: string;
  readonly name: string;
  readonly version: string;
  readonly unavailable?: string;
}

export interface Choices {
  readonly recommended: string;
  readonly options: readonly EngineChoice[];
}

export interface Defaults {
  readonly mode: "recommended" | "custom";
  readonly custom: Readonly<Partial<Record<Capability, string>>>;
}

export interface PreferenceSnapshot {
  readonly revision: string;
  readonly preferences: Defaults;
  readonly catalog: Readonly<Record<Capability, Choices>>;
}

/** No document, saved evaluation, or execution capability is accepted by this preference port. */
export interface EnginePreferences {
  read(session: Session, signal: AbortSignal): Promise<PreferenceSnapshot | undefined>;
  save(
    session: Session,
    revision: string,
    defaults: Defaults,
    signal: AbortSignal,
  ): Promise<PreferenceSnapshot | undefined>;
}

export function chosen({ preferences, catalog }: PreferenceSnapshot, id: Capability) {
  const { recommended, options } = catalog[id];
  const build = preferences.mode === "custom" ? (preferences.custom[id] ?? recommended) : recommended;
  return options.find((option) => option.build === build);
}

export function selectEngine(snapshot: PreferenceSnapshot, id: Capability, build: string): Defaults | undefined {
  const { catalog, preferences } = snapshot;
  const option = catalog[id].options.find((choice) => choice.build === build);
  if (preferences.mode !== "custom" || !option || option.unavailable || chosen(snapshot, id)?.build === build) {
    return undefined;
  }
  return { ...preferences, custom: { ...preferences.custom, [id]: build } };
}
