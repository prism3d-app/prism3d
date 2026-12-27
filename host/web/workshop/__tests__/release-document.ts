import { runtimeFor, type Session } from "../../../../shared/web/src/runtime";
import { initializeRelease } from "../../src/release/document";
import { type ReleaseManifest, releaseManifestId } from "../../src/release-manifest";

/** Change assembly input, not the loader or runtime. Restore after a synchronous or async scenario. */
export async function inComposition(assembly: ReleaseManifest, test: () => Promise<void>) {
  const script = document.getElementById(releaseManifestId);
  if (!script) throw new Error("Test document assembly is missing");
  const previous = script.textContent;
  script.textContent = JSON.stringify(assembly);
  initializeRelease();
  try {
    await test();
  } finally {
    script.textContent = previous;
    initializeRelease();
  }
}

/** Stand in for the shell's access check when a scenario places an element directly. */
export function setReleaseSession(session: Session | null) {
  runtimeFor(document).setSession(session);
}
