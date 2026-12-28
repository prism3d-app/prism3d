import type { OpenWork } from "../../../../shared/web/src/runtime";
import type { Prism3dFrame } from "../frame/frame";
import type { ReleaseManifest } from "../release-manifest";
import { destinationKey } from "./routes";

/** Keep the frame's view of the sessions that apps hold open. */
export function showOpenWork(frame: Prism3dFrame, openWork: OpenWork, manifest: ReleaseManifest, signal: AbortSignal) {
  const show = () =>
    frame.openWork.show(
      openWork.sessions.map(({ name, address, state }) => {
        const { pathname } = new URL(address, location.origin);
        return { name, address, state, destination: destinationKey(manifest, pathname) };
      }),
    );
  signal.addEventListener("abort", openWork.subscribe(show));
  show();
}
