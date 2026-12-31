import { afterEach, expect, test } from "bun:test";
import type { Session } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import {
  type Defaults,
  type EnginePreferences,
  type PreferenceSnapshot,
  selectEngine,
} from "../../../engines/preferences";
import { element } from "../settings";

customElements.define("cad-settings", element);
afterEach(() => document.body.replaceChildren());

const alice: Session = { epoch: 1, access: { profile: "alice", role: "user", version: 1, printer_ids: [] } };
const bob: Session = { ...alice, access: { ...alice.access, profile: "bob" } };
const recommended = { mode: "recommended", custom: {} } as const;
const first = { build: "fixture.base@1", name: "Fixture base", version: "1" };
const other = { build: "fixture.alternative@3", name: "Fixture alternative", version: "3" };
const withdrawn = { build: "fixture.withdrawn@2", name: "Withdrawn fixture", version: "2", unavailable: "Withdrawn" };
const single = { recommended: first.build, options: [first] };
const initial: PreferenceSnapshot = {
  revision: "1",
  preferences: recommended,
  catalog: { solid: single, combine: { ...single, options: [first, other, withdrawn] }, sketch: single },
};

function context(session: Session, visible = true): SectionContext {
  return {
    session,
    installed: [{ id: "cad", settingsSections: ["cad-settings"] }],
    visible,
    ingressPath: "",
    standaloneFilament: false,
    climate: false,
    aiProviders: false,
    invoiceAi: false,
    returnUrl: new URL("https://workshop.invalid/settings?category=cad"),
    reportAvailable() {},
    navigate() {},
  };
}

function mount(port: EnginePreferences | undefined, visit = context(alice)) {
  const view = new element();
  view.preferences = port;
  view.settings = visit;
  document.body.append(view);
  return view;
}

const mode = (name: string) => screen.getByRole("button", { name });
const choose = () => screen.findByRole("button", { name: /^Combining shapes engine/ });

test("a fixture saves exact preferences for new designs and disables withdrawn choices", async () => {
  const writes: unknown[] = [];
  let value = initial;
  const view = mount({
    read: async () => value,
    async save(session, revision, preferences) {
      writes.push([session.access.profile, revision, preferences]);
      value = { ...value, revision: String(Number(revision) + 1), preferences };
      return value;
    },
  });
  const defaultMode = await screen.findByRole("button", { name: "Recommended" });
  expect(defaultMode.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(mode("Choose yourself"));
  const button = await choose();
  button.focus();
  fireEvent.click(button);
  const picker = await screen.findByRole("dialog", { name: "Combining shapes" });
  const withdrawnButton = within(picker).getByRole<HTMLButtonElement>("button", { name: /Withdrawn fixture/ });
  expect(withdrawnButton.disabled).toBe(true);
  fireEvent(picker, new Event("cancel", { cancelable: true }));
  await view.updateComplete;
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  const opened = await screen.findByRole("dialog", { name: "Combining shapes" });
  const base = within(opened).getByRole("button", { name: "Fixture base 1" });
  base.focus();
  fireEvent.keyDown(base, { key: "Tab" });
  expect(document.activeElement).toBe(base);
  fireEvent.keyDown(base, { key: "ArrowDown" });
  expect(document.activeElement).toBe(within(opened).getByRole("button", { name: "Fixture alternative 3" }));
  fireEvent.click(within(opened).getByRole("button", { name: "Fixture alternative 3" }));
  await screen.findByRole("button", { name: "Combining shapes engine: Fixture alternative 3" });
  expect(writes).toEqual([
    ["alice", "1", { mode: "custom", custom: {} }],
    ["alice", "2", { mode: "custom", custom: { combine: other.build } }],
  ]);
  fireEvent.click(mode("Recommended"));
  await waitFor(() => expect(mode("Recommended").getAttribute("aria-pressed")).toBe("true"));
  expect(value.preferences.custom).toEqual({ combine: other.build });
});

test("failed reads and writes preserve confirmed settings and support explicit retry", async () => {
  let reachable = false;
  let writable = false;
  const writes: Defaults[] = [];
  mount({
    async read() {
      return reachable ? initial : undefined;
    },
    async save(_session, _revision, preferences) {
      writes.push(preferences);
      return writable ? { ...initial, preferences } : undefined;
    },
  });
  await screen.findByRole("alert");
  reachable = true;
  fireEvent.click(mode("Try again"));
  await screen.findByRole("button", { name: "Choose yourself" });
  fireEvent.click(mode("Choose yourself"));
  await screen.findByRole("alert");
  expect(mode("Recommended").getAttribute("aria-pressed")).toBe("true");
  writable = true;
  fireEvent.click(mode("Try again"));
  await waitFor(() => expect(mode("Choose yourself").getAttribute("aria-pressed")).toBe("true"));
  expect(writes).toEqual([
    { mode: "custom", custom: {} },
    { mode: "custom", custom: {} },
  ]);
});

test("an abandoned preference write cannot render as the next profile's result", async () => {
  const save = Promise.withResolvers<PreferenceSnapshot>();
  const requests: AbortSignal[] = [];
  const view = mount(
    {
      read: async () => initial,
      async save(_session, _revision, _preferences, signal) {
        requests.push(signal);
        return save.promise;
      },
    },
    context(alice, false),
  );
  await view.updateComplete;
  expect(screen.queryByRole("heading", { name: "Geometry engines" })).toBeNull();
  view.settings = context(alice);
  fireEvent.click(await screen.findByRole("button", { name: "Choose yourself" }));
  view.settings = context(bob);
  await view.updateComplete;
  expect(requests[0]?.aborted).toBe(true);
  save.resolve({ ...initial, preferences: { mode: "custom", custom: { combine: other.build } } });
  await view.updateComplete;
  await waitFor(() => expect(mode("Recommended").getAttribute("aria-pressed")).toBe("true"));
  expect(screen.queryByRole("button", { name: /^Combining shapes engine/ })).toBeNull();
});

test("without a supplied settings port the publication renders no control", async () => {
  const view = mount(undefined);
  await view.updateComplete;
  expect(screen.queryByRole("heading", { name: "Geometry engines" })).toBeNull();
});

test("a preference change refuses an unknown, withdrawn, already selected or non-custom build", () => {
  const custom = { ...initial, preferences: { mode: "custom", custom: {} } as const };
  expect(selectEngine(initial, "combine", other.build)).toBeUndefined();
  expect(selectEngine(custom, "combine", "unknown@0")).toBeUndefined();
  expect(selectEngine(custom, "combine", withdrawn.build)).toBeUndefined();
  expect(selectEngine(custom, "combine", first.build)).toBeUndefined();
});
