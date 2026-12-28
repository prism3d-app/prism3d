import { afterEach, expect, test } from "bun:test";
import { within } from "@testing-library/dom";
import { Prism3dFrame } from "../frame/frame";
import type { RunningWork } from "../frame/open-work";
import { releaseManifestId } from "../release-manifest";

const library = "/workspace/library";
const cad = "/workspace/cad";
const design: RunningWork = { name: "Spool holder", address: `${cad}?view=top`, state: "open", destination: cad };
const prefix = "/api/hassio_ingress/test";

afterEach(() => {
  document.body.replaceChildren();
  document.getElementById(releaseManifestId)?.remove();
  delete document.documentElement.dataset["filamentHost"];
  delete document.documentElement.dataset["ingressPath"];
  document.defaultView?.localStorage.removeItem("prism3d.sidebar");
});

async function frameWith(...items: RunningWork[]) {
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = releaseManifestId;
  const app = { settingsSections: [], elements: [] };
  script.textContent = JSON.stringify({
    apps: [
      {
        ...app,
        id: "projects",
        apiBase: "/api/projects/",
        routes: [{ path: library, element: "projects-page" }],
        sidebar: [{ path: library, label: "Library", group: "workspace" }],
      },
      {
        ...app,
        id: "cad",
        apiBase: "/api/cad/",
        routes: [{ path: cad, element: "cad-page" }],
        sidebar: [{ path: cad, label: "CAD", group: "workspace" }],
      },
    ],
  });
  document.head.append(script);
  const frame = new Prism3dFrame();
  frame.current = "Library";
  frame.navigationPath = library;
  frame.accessRole = "member";
  frame.openWork.show(items);
  document.body.append(frame);
  await frame.updateComplete;
  const query = within(frame);
  return {
    frame,
    link: () => query.queryByRole("link", { name: /^Return to/ }),
    announced: () => query.queryByRole("status")?.textContent,
    status: () => frame.querySelector(".open-work-status"),
    async show(...next: RunningWork[]) {
      frame.openWork.show(next);
      await frame.updateComplete;
    },
    async open(section: "CAD" | "Library" | null) {
      frame.current = section;
      frame.navigationPath = section === "CAD" ? cad : library;
      await frame.updateComplete;
    },
  };
}

test.each([
  ["open", "Design open"],
  ["working", "Agent working"],
  ["stopped", "Agent stopped · Error"],
] as const)(
  "a session that is %s has a link after the main sections, never shown as selected",
  async (state, label) => {
    const { frame, link, status } = await frameWith({ ...design, state });
    expect(link()?.getAttribute("aria-label")).toBe(`Return to Spool holder · ${label}`);
    expect(link()?.getAttribute("href")).toBe(design.address);
    expect(link()?.hasAttribute("aria-current")).toBe(false);
    const workspace = within(frame).getByRole("button", { name: "Workspace" });
    expect(workspace.closest(".sidebar-navigation-group")?.nextElementSibling).toBe(link());
    workspace.click();
    await frame.updateComplete;
    expect(workspace.getAttribute("aria-expanded")).toBe("false");
    expect(link()).not.toBeNull();
    expect(link()?.querySelector(".open-work-state")?.textContent).toBe(label);
    expect(status()?.querySelector(".open-work-state")?.textContent).toBe(`${label} · Widen this window to return.`);
    expect(status()?.querySelector("a, button")).toBeNull();
  },
);

test("without a session there is no link, status or live region", async () => {
  const { link, status, announced, show } = await frameWith();
  expect([link(), status(), announced()]).toEqual([null, null, undefined]);
  await show(design);
  expect(link()).not.toBeNull();
  await show();
  expect([link(), status(), announced()]).toEqual([null, null, undefined]);
});

test("the active editor hides its own shortcut by destination, independently of its label", async () => {
  const { frame, link, status } = await frameWith(design);
  expect(link()).not.toBeNull();
  frame.navigationPath = cad;
  await frame.updateComplete;
  expect(link()).toBeNull();
  expect(status()).not.toBeNull();
  frame.navigationPath = library;
  await frame.updateComplete;
  expect(link()).not.toBeNull();
});

test("a change of state is announced elsewhere, and not in the session's own section", async () => {
  const { link, announced, show, open, status } = await frameWith(design);
  expect(announced()).toBe("");
  await show({ ...design, state: "working" });
  expect(announced()).toBe("Spool holder · Agent working");

  await open("CAD");
  expect(link()).toBeNull();
  expect(status()).not.toBeNull();
  expect(announced()).toBe("");
  await show({ ...design, state: "stopped" });
  expect(announced()).toBe("");
  await open("Library");
  expect(announced()).toBe("");
  expect(link()?.dataset["state"]).toBe("stopped");
});

test("nothing about a session shows while access is not verified", async () => {
  const { link, status, announced, open } = await frameWith(design);
  await open(null);
  expect([link(), status(), announced()]).toEqual([null, null, ""]);
  await open("Library");
  expect(link()).not.toBeNull();
});

test("a change while access is not verified is read once it is, by the region that was already there", async () => {
  const { frame, announced, show, open } = await frameWith(design);
  const region = within(frame).getByRole("status");
  await open(null);
  await show({ ...design, state: "stopped" });
  expect(announced()).toBe("");
  await open("Library");
  expect(within(frame).getByRole("status")).toBe(region);
  expect(announced()).toBe("Spool holder · Agent stopped · Error");
});

test("a link that comes back does not show the hint its predecessor had under the pointer", async () => {
  const { frame, link, open } = await frameWith(design);
  within(frame).getByRole("button", { name: "Collapse sidebar" }).click();
  await frame.updateComplete;
  link()?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  await frame.updateComplete;
  expect(within(frame).queryByRole("tooltip")).not.toBeNull();
  await open("CAD");
  await open("Library");
  expect(link()).not.toBeNull();
  expect(within(frame).queryByRole("tooltip")).toBeNull();
});

test("the collapsed sidebar names the session on hover, and the link keeps the ingress prefix", async () => {
  document.documentElement.dataset["filamentHost"] = "home-assistant";
  document.documentElement.dataset["ingressPath"] = prefix;
  const { frame, link } = await frameWith({ ...design, state: "working" });
  expect(link()?.getAttribute("href")).toBe(`${prefix}${design.address}`);
  const hover = async () => {
    link()?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await frame.updateComplete;
    return link()?.querySelector("[role=tooltip]")?.textContent;
  };
  expect(await hover()).toBeUndefined();
  within(frame).getByRole("button", { name: "Collapse sidebar" }).click();
  await frame.updateComplete;
  expect(await hover()).toBe("Return to Spool holder · Agent working");
});
