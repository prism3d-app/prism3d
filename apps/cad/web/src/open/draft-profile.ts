import type { BrowserRuntime } from "@prism3d/shared/runtime";

/** Unknown and shared browsers cannot read or write the personal draft store. */
export function draftProfile({ session }: BrowserRuntime) {
  return session?.remembered ? session.access.profile : undefined;
}
