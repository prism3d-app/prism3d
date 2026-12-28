import { expect, type Locator } from "@playwright/test";

/** Where each link in a navigation leads, in the order they are listed. */
export function destinations(nav: Locator) {
  return nav.getByRole("link").evaluateAll((links: HTMLAnchorElement[]) => links.map((link) => link.pathname));
}

type Group = "Workspace" | "Printers" | "Filament";

export const groupButton = (nav: Locator, name: Group) => nav.getByRole("button", { name, exact: true });
export const workspaceButton = (nav: Locator) => groupButton(nav, "Workspace");

export async function expandGroup(nav: Locator, name: Group) {
  const trigger = groupButton(nav, name);
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) === "false") await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
}

export const expandWorkspace = (nav: Locator) => expandGroup(nav, "Workspace");

/** Open the disclosure if needed, then find a real destination (not a page-local chip). */
export async function groupLink(nav: Locator, group: Group, name: string) {
  await expandGroup(nav, group);
  return nav.getByRole("link", { name, exact: true });
}

export const workspaceLink = (nav: Locator, name: "Library" | "Discover" | "CAD" | "Slicer") =>
  groupLink(nav, "Workspace", name);
