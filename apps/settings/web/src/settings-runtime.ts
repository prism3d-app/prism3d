import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import type { SectionContext } from "../../../../shared/web/src/settings";

interface RuntimeHost extends HTMLElement {
  runtime?: BrowserRuntime | undefined;
}

export function settingsRuntime(element: HTMLElement) {
  const host = element.closest<RuntimeHost>("settings-page");
  return host?.runtime ?? runtimeFor(element.ownerDocument);
}

export function contributes({ installed }: Pick<SectionContext, "installed">, owner: string, tag: string) {
  return installed.some(({ id, settingsSections }) => id === owner && settingsSections.includes(tag));
}
