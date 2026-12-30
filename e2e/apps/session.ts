import type { Page } from "@playwright/test";
import type { Access } from "../../shared/web/src/runtime";

/** Isolated apps use the Host preview, not a release shell or a sign-in flow. */
export function userSession(page: Page, profile = "maker", browser = "personal") {
  const access: Access = { role: "user", profile, version: 1, printer_ids: null };
  return page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: access, headers: { "X-Prism3D-Browser-Mode": browser } }),
  );
}
