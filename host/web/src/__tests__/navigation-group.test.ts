import { afterEach, expect, jest, test } from "bun:test";
import { fireEvent, getByRole, queryByRole } from "@testing-library/dom";
import { html, LitElement } from "lit";
import { NavigationGroups } from "../frame/navigation-group";
import { sidebarLink } from "../frame/sidebar-link";
import { SidebarTooltips } from "../frame/tooltips";

const equipment = {
  id: "equipment",
  label: "Equipment",
  items: [
    { path: "/equipment/editor", label: "Tool editor", desktopOnly: true },
    { path: "/equipment/list", label: "Tool list" },
  ],
};
const materials = {
  id: "materials",
  label: "Materials",
  items: [{ path: "/materials/all", label: "Material list" }],
};
const workspace = {
  id: "workspace",
  label: "Workspace",
  items: [{ path: "/workspace/library", label: "Library" }],
};

class NavigationFixture extends LitElement {
  static override properties = {
    current: { attribute: false },
    navigationPath: { attribute: false },
    collapsed: { attribute: false },
  };

  declare current: string | null;
  declare navigationPath: string;
  declare collapsed: boolean;
  readonly #tips = new SidebarTooltips(this);
  readonly #groups = new NavigationGroups(this, this.#tips);

  constructor() {
    super();
    this.current = null;
    this.navigationPath = "/";
    this.collapsed = false;
  }

  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return html`<aside class="sidebar"><nav aria-label="Main">
      ${this.#groups.primary("fixture-nav", [equipment, materials, workspace], this.collapsed, (item, options) =>
        sidebarLink(item, this, this.#tips, () => {}, options),
      )}
    </nav></aside>`;
  }
}

customElements.define("test-navigation-group", NavigationFixture);

async function mount(current: string | null = null, collapsed = false) {
  const frame = new NavigationFixture();
  frame.current = current;
  frame.collapsed = collapsed;
  document.body.append(frame);
  await frame.updateComplete;
  return frame;
}

const button = (scope: HTMLElement, name: string) => getByRole(scope, "button", { name });
const expanded = (trigger: HTMLElement) => trigger.getAttribute("aria-expanded");

function hover(trigger: HTMLElement, pointerType: "mouse" | "pen" | "touch" = "mouse") {
  trigger.dispatchEvent(new PointerEvent("pointerenter", { pointerType }));
}

afterEach(() => {
  document.body.replaceChildren();
  jest.useRealTimers();
  delete document.documentElement.dataset["filamentHost"];
  delete document.documentElement.dataset["ingressPath"];
});

function pointerOverGroup(trigger: HTMLElement, inside: boolean) {
  trigger.parentElement?.dispatchEvent(
    new PointerEvent(inside ? "pointerenter" : "pointerleave", {
      pointerType: "mouse",
    }),
  );
}

async function passTime(frame: NavigationFixture, time: number) {
  jest.advanceTimersByTime(time);
  await frame.updateComplete;
}

test.each([
  ["Equipment", "Tool list", "/equipment/list", false],
  ["Equipment", "Tool list", "/equipment/list", true],
  ["Workspace", "Library", "/workspace/library", false],
  ["Workspace", "Library", "/workspace/library", true],
] as const)(
  "%s only previews a deliberate hover and auto-closes (%s, %s, rail=%s)",
  async (group, name, path, rail) => {
    const frame = await mount(null, rail);
    jest.useFakeTimers();
    const trigger = button(frame, group);
    hover(trigger);
    await passTime(frame, 100);
    expect(expanded(trigger)).toBe("false");
    pointerOverGroup(trigger, false);
    await passTime(frame, 300);
    expect(expanded(trigger)).toBe("false");

    pointerOverGroup(trigger, true);
    hover(trigger);
    await passTime(frame, 250);
    expect(getByRole(frame, "link", { name }).getAttribute("href")).toBe(path);
    pointerOverGroup(trigger, false);
    await passTime(frame, 50);
    pointerOverGroup(trigger, true);
    await passTime(frame, 250);
    expect(expanded(trigger)).toBe("true");
    pointerOverGroup(trigger, false);
    await passTime(frame, 250);
    expect(expanded(trigger)).toBe("false");
  },
);

test.each([
  [false, "true"],
  [true, "false"],
] as const)(
  "moving to another group keeps the expanded preview until the pointer leaves both (rail=%s)",
  async (rail, kept) => {
    const frame = await mount(null, rail);
    jest.useFakeTimers();
    const equipment = button(frame, "Equipment");
    const materials = button(frame, "Materials");
    pointerOverGroup(equipment, true);
    hover(equipment);
    await passTime(frame, 250);
    pointerOverGroup(equipment, false);
    pointerOverGroup(materials, true);
    hover(materials);
    await passTime(frame, 200);
    expect(expanded(equipment)).toBe("true");
    await passTime(frame, 50);
    expect(expanded(equipment)).toBe(kept);
    expect(expanded(materials)).toBe("true");
    pointerOverGroup(materials, false);
    await passTime(frame, 250);
    expect(expanded(equipment)).toBe("false");
    expect(expanded(materials)).toBe("false");
  },
);

test("opening a group from the keyboard does not strand a preview the pointer just left", async () => {
  const frame = await mount();
  jest.useFakeTimers();
  const equipment = button(frame, "Equipment");
  const materials = button(frame, "Materials");
  materials.focus();
  pointerOverGroup(equipment, true);
  hover(equipment);
  await passTime(frame, 250);
  pointerOverGroup(equipment, false);
  fireEvent.keyDown(materials, { key: "ArrowRight" });
  await passTime(frame, 250);
  expect(expanded(equipment)).toBe("false");
  expect(expanded(materials)).toBe("true");
});

test("clicking Workspace pins it immediately and a route change cancels an unfinished hover", async () => {
  const frame = await mount();
  jest.useFakeTimers();
  const trigger = button(frame, "Workspace");
  hover(trigger);
  trigger.click();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("true");
  pointerOverGroup(trigger, false);
  await passTime(frame, 300);
  expect(expanded(trigger)).toBe("true");

  trigger.click();
  hover(trigger);
  frame.navigationPath = "/equipment/list";
  await frame.updateComplete;
  await passTime(frame, 300);
  expect(expanded(trigger)).toBe("false");
});

test("a Workspace hover preview never hides a focused link or leaves it pinned", async () => {
  const frame = await mount();
  jest.useFakeTimers();
  const trigger = button(frame, "Workspace");
  hover(trigger);
  await passTime(frame, 250);
  const library = getByRole(frame, "link", { name: "Library" });
  library.focus();
  pointerOverGroup(trigger, false);
  await passTime(frame, 250);
  expect(document.activeElement).toBe(library);
  expect(expanded(trigger)).toBe("true");
  const outside = button(frame, "Materials");
  outside.focus();
  await frame.updateComplete;
  expect(document.activeElement).toBe(outside);
  expect(expanded(trigger)).toBe("false");
});

test("the current destination's group opens on arrival and preserves its manual close until a new path", async () => {
  const frame = await mount("Tool list");
  const trigger = button(frame, "Equipment");
  expect(expanded(trigger)).toBe("true");
  expect(trigger.getAttribute("aria-current")).toBeNull();
  expect(getByRole(frame, "link", { name: "Tool list" }).getAttribute("aria-current")).toBe("page");
  trigger.click();
  await frame.updateComplete;
  expect(queryByRole(frame, "link", { name: "Tool list" })).toBeNull();
  frame.requestUpdate();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("false");
  frame.navigationPath = "/equipment/list";
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("true");
});

test("the expanded sidebar can show separate groups until a page change closes the unrelated group", async () => {
  const frame = await mount();
  const equipment = button(frame, "Equipment");
  const materials = button(frame, "Materials");
  equipment.click();
  await frame.updateComplete;
  expect(expanded(equipment)).toBe("true");
  materials.click();
  await frame.updateComplete;
  expect(expanded(equipment)).toBe("true");
  expect(expanded(materials)).toBe("true");
  frame.current = "Tool list";
  await frame.updateComplete;
  expect(expanded(equipment)).toBe("true");
  expect(expanded(materials)).toBe("false");
});

test("expanding the rail reveals the group for the current destination", async () => {
  const frame = await mount("Tool list", true);
  const trigger = button(frame, "Equipment");
  expect(expanded(trigger)).toBe("false");
  frame.collapsed = false;
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("true");
});

test("mouse preview followed by activation keeps the group open until the next activation", async () => {
  const frame = await mount(null, true);
  jest.useFakeTimers();
  const trigger = button(frame, "Equipment");
  hover(trigger);
  await passTime(frame, 250);
  expect(expanded(trigger)).toBe("true");
  trigger.click();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("true");
  trigger.click();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("false");
});

test("touch and pen hovering do not open a group", async () => {
  const frame = await mount(null, true);
  jest.useFakeTimers();
  const trigger = button(frame, "Equipment");
  for (const pointer of ["touch", "pen"] satisfies readonly ("touch" | "pen")[]) {
    hover(trigger, pointer);
    await passTime(frame, 250);
    expect(expanded(trigger)).toBe("false");
  }
});

test("the phone group opens by activation and Right focuses the first phone destination", async () => {
  const dom: unknown = Reflect.get(window, "happyDOM");
  if (!dom || typeof dom !== "object" || !("setViewport" in dom) || typeof dom.setViewport !== "function")
    throw new Error("Expected Happy DOM viewport controls");
  const width = window.innerWidth;
  try {
    dom.setViewport({ width: 390 });
    const frame = await mount();
    jest.useFakeTimers();
    const trigger = button(frame, "Equipment");
    hover(trigger);
    await passTime(frame, 250);
    expect(expanded(trigger)).toBe("false");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    await frame.updateComplete;
    expect(document.activeElement).toBe(getByRole(frame, "link", { name: "Tool list" }));
  } finally {
    dom.setViewport({ width });
  }
});

test("Left closes the rail flyout and returns focus to its trigger", async () => {
  const frame = await mount(null, true);
  const trigger = button(frame, "Equipment");
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  await frame.updateComplete;
  const first = getByRole(frame, "link", { name: "Tool editor" });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: "ArrowLeft" });
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

test("focus leaving a rail preview closes it without pulling focus back from the page", async () => {
  const frame = await mount(null, true);
  const outside = document.createElement("input");
  document.body.append(outside);
  jest.useFakeTimers();
  const trigger = button(frame, "Equipment");
  hover(trigger);
  await passTime(frame, 250);
  getByRole(frame, "link", { name: "Tool editor" }).focus();
  pointerOverGroup(trigger, false);
  await passTime(frame, 250);
  expect(expanded(trigger)).toBe("true");
  outside.focus();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("false");
  expect(document.activeElement).toBe(outside);
});

test("clicking the page, not moving focus there, dismisses a pinned rail group", async () => {
  const frame = await mount(null, true);
  const outside = document.createElement("input");
  document.body.append(outside);
  const trigger = button(frame, "Equipment");
  trigger.click();
  await frame.updateComplete;
  getByRole(frame, "link", { name: "Tool editor" }).focus();
  outside.focus();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("true");
  outside.click();
  await frame.updateComplete;
  expect(expanded(trigger)).toBe("false");
  expect(document.activeElement).toBe(outside);
});

test("a group destination keeps its release navigation label and ingress URL", async () => {
  document.documentElement.dataset["filamentHost"] = "home-assistant";
  document.documentElement.dataset["ingressPath"] = "/api/hassio_ingress/test";
  const frame = await mount();
  button(frame, "Equipment").click();
  await frame.updateComplete;
  const link = getByRole(frame, "link", { name: "Tool list" });
  expect(link.getAttribute("href")).toBe("/api/hassio_ingress/test/equipment/list");
  expect(link.getAttribute("data-destination")).toBe("Tool list");
});
