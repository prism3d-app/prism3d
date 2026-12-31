import { type BrowserRuntime, runtimeFor, type Session } from "@prism3d/shared/runtime";
import type { CadEditor } from "../../apps/cad/web/src/elements/editor/editor";
import type { EngineComparison } from "../../apps/cad/web/src/elements/editor/engine-comparison";
import type { element } from "../../apps/cad/web/src/elements/settings/settings";
import { chosen, type PreferenceSnapshot } from "../../apps/cad/web/src/engines/preferences";
import { fixtureDesign } from "../../apps/cad/web/src/operations/__tests__/engine-control-fixture";
import { readReleaseManifest } from "../../host/web/src/release-manifest";

const current = { build: "fixture.base@1", name: "Fixture base", version: "1" };
const alternate = { build: "fixture.alternative@2", name: "Fixture alternative", version: "2" };
const fixed = { recommended: current.build, options: [current] };
const baseBuild = { id: current.build, title: `${current.name} ${current.version}` };
const candidateBuild = { id: alternate.build, title: `${alternate.name} ${alternate.version}` };
const authority = new AbortController();
type Fixture = Awaited<ReturnType<typeof fixtureDesign>>;
let fixture: Fixture | undefined;
let preferences: PreferenceSnapshot = {
  revision: "1",
  preferences: { mode: "recommended", custom: {} },
  catalog: { solid: fixed, combine: { ...fixed, options: [current, alternate] }, sketch: fixed },
};

async function settingsCard(runtime: BrowserRuntime, session: Session) {
  const settings = (await runtime.place("cad", "cad-settings")) as InstanceType<typeof element>;
  settings.settings = {
    session,
    visible: true,
    installed: [{ id: "cad", settingsSections: ["cad-settings"] }],
    ingressPath: "",
    standaloneFilament: false,
    climate: false,
    aiProviders: false,
    invoiceAi: false,
    returnUrl: new URL(location.href),
    reportAvailable() {},
    navigate() {},
  };
  settings.preferences = {
    read: async (profile, signal) => (profile === session && !signal.aborted ? preferences : undefined),
    async save(profile, revision, defaults, signal) {
      if (profile !== session || revision !== preferences.revision || signal.aborted) return undefined;
      preferences = { ...preferences, revision: String(Number(revision) + 1), preferences: defaults };
      return preferences;
    },
  };
  return settings;
}

function comparisonPort(runtime: BrowserRuntime, trial: Fixture): EngineComparison {
  return {
    choices(design) {
      if (design !== trial.design || !runtime.sessionSignal || authority.signal.aborted) return undefined;
      const usingBase = trial.originalIsCurrent();
      return {
        capability: "Combining shapes",
        current: usingBase ? baseBuild : candidateBuild,
        options: usingBase ? [baseBuild, candidateBuild] : [candidateBuild],
        lifetime: AbortSignal.any([authority.signal, runtime.sessionSignal]),
      };
    },
    async compare(design, choices, build, signal) {
      if (design !== trial.design || build.id !== candidateBuild.id)
        return { report: { ok: false, reason: "unsupported" } };
      return trial.compare(choices.lifetime, signal);
    },
  };
}

export async function attach() {
  const runtime = runtimeFor(document);
  const editor = document.querySelector<CadEditor>("cad-editor");
  const session = runtime.session;
  const publication = readReleaseManifest(document).apps.find(({ id }) => id === "cad");
  const main = editor?.closest("main");
  if (!editor || !main || !session || !publication)
    throw new Error("Expected the installed CAD editor and Host session");
  if (editor.engineComparison || publication.settingsSections.includes("cad-settings")) {
    throw new Error("The release advertises fixture controls before opt-in");
  }
  const settings = await settingsCard(runtime, session);
  fixture = await fixtureDesign(runtime);
  // The published page/editor remain mounted; only this disposable test supplies these two ports and design.
  editor.design = fixture.design;
  editor.engineComparison = comparisonPort(runtime, fixture);
  main.prepend(settings);
}

function attached() {
  if (!fixture) throw new Error("The installed comparison fixture is not attached");
  return fixture;
}

export async function saved() {
  const fixture = attached();
  const { steps, digest, recipe } = await fixture.savedRecipe();
  return {
    preferredBuild: chosen(preferences, "combine")?.build,
    steps,
    digest,
    pins: recipe.pins,
    compareCalls: fixture.compareCalls(),
  };
}

export function withdraw() {
  authority.abort();
}
