import { expect, type Page, type Worker } from "@playwright/test";
import type { DesignSession } from "./fixtures/stand-in/web/src/elements/design/session";
import { expandWorkspace, groupLink } from "./shell-navigation";
import { standInCad } from "./stand-in-app";

const permissions = "**/api/session/permissions";
const groups = new Map<string, "Printers" | "Filament" | "Workspace">([
  ["All printers", "Printers"],
  ["Print queue", "Printers"],
  ["Maintenance", "Printers"],
  ["Parts & supplies", "Printers"],
  ["Timelapses", "Printers"],
  ["My spools", "Filament"],
  ["Catalog", "Filament"],
  ["Places", "Filament"],
  ["Library", "Workspace"],
  ["Discover", "Workspace"],
]);

/** The stand-in app's page, and the worker behind the design it holds open. */
export function standIn(page: Page, label: "Stand-in" | "CAD" = "Stand-in") {
  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  const link = sidebar.getByRole("link", { name: label, exact: true });
  const design = page.getByRole("status", { name: "Design" });
  const run = () => design.getAttribute("data-run");
  const beats = async () => Number(await design.getAttribute("data-beats"));

  return {
    sidebar,
    link,
    design,
    /** Open a design and put it to work. */
    async start() {
      if (label === "CAD") await expandWorkspace(nav);
      await link.click();
      const starting = page.waitForEvent("worker");
      await page.getByRole("button", { name: "Open design" }).click();
      const worker = await starting;
      await expect(design).toHaveAttribute("data-run", /./);
      await page.getByRole("button", { name: "Start work" }).click();
      await expect(design).toHaveAttribute("data-state", "working");
      return { worker, run: await run(), beats: await beats() };
    },
    /** The page shows the same run, which went on in the meantime. */
    async expectSame(before: { worker: Worker; run: string | null; beats: number }) {
      await expect(design).toHaveAttribute("data-state", "working");
      expect(await run()).toBe(before.run);
      expect(await beats()).toBeGreaterThan(before.beats);
      expect(page.workers()).toEqual([before.worker]);
    },
    /** Every other section this release installs, by its sidebar name. */
    async sections() {
      await expandWorkspace(nav);
      const names = await sidebar
        .locator("a[data-destination]")
        .evaluateAll((links: HTMLElement[]) => links.map(({ dataset }) => dataset["destination"] ?? ""));
      return names.filter((name) => name !== label);
    },
    async visit(section: string) {
      const group = groups.get(section);
      const opened = group
        ? await groupLink(nav, group, section)
        : sidebar.getByRole("link", { name: section, exact: true });
      await opened.click();
      await expect(opened).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("main").locator(":scope > [role=status]")).toHaveCount(0);
      await expect(design).toHaveCount(0);
    },
    /** The page's own handle for the session the shell holds. */
    session: () =>
      page.evaluateHandle(async (runtimeModule) => {
        const { runtimeFor }: typeof import("../shared/web/src/runtime") = await import(runtimeModule);
        // The stand-in app is the only one that holds a session.
        return runtimeFor(document).openWork.sessions[0] as DesignSession;
      }, "@prism3d/shared/runtime"),
    held: () =>
      page.evaluate(async (runtimeModule) => {
        const { runtimeFor }: typeof import("../shared/web/src/runtime") = await import(runtimeModule);
        return runtimeFor(document).openWork.sessions.map(({ name, address, state }) => ({ name, address, state }));
      }, "@prism3d/shared/runtime"),
  };
}

export const heldDesign = { name: "Spool holder", address: "/stand-in", state: "working" };

/** Leave a working design, go through every installed section and find it still running. */
export async function keepsRunning(page: Page, label: "Stand-in" | "CAD" = "Stand-in") {
  const app = standIn(page, label);
  const before = await app.start();
  const sections = await app.sections();
  for (const section of sections) await app.visit(section);
  expect(await app.held()).toEqual([label === "CAD" ? { ...heldDesign, address: standInCad } : heldDesign]);
  await app.sidebar.getByRole("link", { name: `Return to ${heldDesign.name} · Agent working`, exact: true }).click();
  await app.expectSame(before);
  return { app, before, sections };
}

/** Answer the next access checks with a status, as an outage or a denial does, and ask now. */
export async function answerAccess(page: Page, status: number) {
  await page.route(permissions, (route) => route.fulfill({ status }));
  await checkAccess(page);
}

export async function restoreAccess(page: Page) {
  await page.unroute(permissions);
  await checkAccess(page);
}

const checkAccess = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
