import { expect, type Locator } from "@playwright/test";

/** Where each link in a navigation leads, in the order they are listed. */
export function destinations(nav: Locator) {
  return nav.getByRole("link").evaluateAll((links: HTMLAnchorElement[]) => links.map((link) => link.pathname));
}

export const workspaceButton = (nav: Locator) => nav.getByRole("button", { name: "Workspace", exact: true });

export async function expandWorkspace(nav: Locator) {
  const trigger = workspaceButton(nav);
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) === "false") await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
}

/** Open the disclosure if needed, then find a real destination (not a page-local chip). */
export async function workspaceLink(nav: Locator, name: "Library" | "Discover") {
  await expandWorkspace(nav);
  return nav.getByRole("link", { name, exact: true });
}
