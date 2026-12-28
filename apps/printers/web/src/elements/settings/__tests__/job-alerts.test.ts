import { expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { fixture, settle, status, user } from "../../../settings/__tests__/fixture";
import { element } from "../settings";

const read = "GET /api/printers/job-alerts";
const list = "GET /api/settings/notifications";
const save = "PUT /api/printers/job-alerts";
const revision = "67156da3-620e-499c-889b-8359d95ddd16";
const next = "1896056c-abd2-4660-9835-8a297c78f4b4";
const target = { id: "b5edb786-8bb1-4059-a89d-d190d224e35b", revision: next };
const bench = { ...target, provider: "home_assistant", enabled: true, needs_relink: false, name: "Bench alerts" };
const empty = {
  revision,
  destinations: [],
  started: null,
  failed: null,
  finished: null,
  plate_check_enabled: false,
  photos: [],
  photo_destinations: [],
  progress: {
    milestones: [25, 50, 75],
    near_end: 95,
    milestones_enabled: false,
    near_end_enabled: false,
    bambu_error_enabled: false,
  },
};
function edit<T extends { readonly photo_destinations: unknown }>(view: T) {
  const { photo_destinations: _, ...policy } = view;
  return policy;
}
const selected = { ...empty, destinations: [target], started: "S/{printer}" };
const overview = (destinations: unknown[]) => Response.json({ source_revision: revision, destinations });
const mount = (routes: Parameters<typeof fixture>[2] = {}, input?: Parameters<typeof fixture>[3]) =>
  fixture(
    "printers-settings",
    element,
    {
      [read]: () => Response.json(empty),
      [list]: () => overview([bench]),
      ...routes,
    },
    input,
  );

test("an Admin chooses an exact destination and edits only the started template for the Workshop", async () => {
  const view = mount();
  const { screen } = view;
  const recipient = await screen.findByRole<HTMLInputElement>("checkbox", { name: bench.name });
  expect(recipient.checked).toBe(false);
  fireEvent.click(recipient);
  fireEvent.click(screen.getByRole("button", { name: "Print events" }));
  const started = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Print started" });
  expect(started.checked).toBe(false);
  fireEvent.click(started);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Message templates" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print started" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  fireEvent.input(input, { target: { value: "S/{printer}" } });
  view.element.settings = { ...view.settings, visible: false };
  await view.element.updateComplete;
  expect(view.sent(save)).toEqual([]);
  view.element.settings = view.settings;
  await view.element.updateComplete;
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe("S/{printer}");
  const preview = screen.getByRole<HTMLButtonElement>("button", { name: "Preview" });
  await waitFor(() => expect(preview.disabled).toBe(false));
  fireEvent.click(preview);
  fireEvent.click(await screen.findByRole("button", { name: "Apply to draft" }));
  expect(view.sent(save)).toEqual([]);
  const confirmed = { ...selected, revision: next };
  view.route(save, () => {
    view.route(read, () => Response.json(confirmed));
    return Response.json(confirmed);
  });
  const submit = await screen.findByRole<HTMLButtonElement>("button", { name: "Save alerts" });
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() => expect(view.sent(save)).toEqual([edit(selected)]));
  await waitFor(() =>
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: bench.name }).disabled).toBe(false),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: bench.name }));
  fireEvent.click(await screen.findByRole("button", { name: "Save alerts" }));
  await waitFor(() => expect(view.sent(save)).toEqual([edit(selected), edit({ ...confirmed, destinations: [] })]));
});

test("the printer alerts bookmark opens the owner’s Help and hides unmounted destination management", async () => {
  const view = mount();
  await view.screen.findByRole("checkbox", { name: bench.name });
  const card = view.screen.getByRole("region", { name: "Printer alerts" });
  expect(card.id).toBe("printer-alerts");
  const entries: unknown[] = [];
  card.addEventListener("learn-more", (event) => {
    if (event instanceof CustomEvent) entries.push(event.detail);
  });
  fireEvent.click(within(card).getByRole("button", { name: "Learn more" }));
  expect(entries).toEqual(["printers.printer-alerts"]);
  expect(view.screen.queryByRole("link", { name: "Manage destinations" })).toBeNull();
});

test("photo consent can be turned off for its exact recipient without changing either text selection", async () => {
  const hosted = { ...target, id: revision, provider: "ntfy", enabled: true, needs_relink: false, name: "Hosted ntfy" };
  const id = { id: hosted.id, revision: hosted.revision };
  const saved = { ...selected, destinations: [target, id], photos: [id], photo_destinations: [id] };
  const view = mount({
    [read]: () => Response.json(saved),
    [list]: () => overview([bench, hosted]),
    [save]: () => Response.json({ ...saved, photos: [], revision: next }),
  });
  const { screen } = view;
  const photo = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Include photos for Hosted ntfy" });
  expect(photo.checked).toBe(true);
  expect(screen.queryByRole("checkbox", { name: "Include photos for Bench alerts" })).toBeNull();
  expect(view.document.getElementById(photo.getAttribute("aria-describedby") ?? "")?.dataset["photoDisclosure"]).toBe(
    id.id,
  );
  fireEvent.click(photo);
  await view.element.updateComplete;
  expect(view.sent(save)).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Save alerts" }));
  await waitFor(() => expect(view.sent(save)).toEqual([{ ...edit(saved), photos: [] }]));
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: bench.name }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: hosted.name }).checked).toBe(true);
});

test("thresholds and new events are edited independently and review never writes settings", async () => {
  const view = mount();
  const { screen } = view;
  await screen.findByRole("checkbox", { name: bench.name });
  fireEvent.click(screen.getByRole("button", { name: "Print events" }));
  const enabled = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Approaching completion" });
  expect(enabled.checked).toBe(false);
  fireEvent.click(enabled);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Progress and photos" }));
  const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "Progress milestones (%)" });
  const end = screen.getByRole<HTMLInputElement>("textbox", { name: "Near the end (%)" });
  expect(input.value).toBe("25, 50, 75");
  expect(end.value).toBe("95");
  for (const bad of ["", "20, 20", "2.5", "0", "98", "75, 25"]) {
    fireEvent.input(input, { target: { value: bad } });
    await view.element.updateComplete;
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review changes" }).disabled).toBe(true);
  }
  fireEvent.input(input, { target: { value: "30, 60" } });
  await view.element.updateComplete;
  fireEvent.input(end, { target: { value: "90" } });
  await view.element.updateComplete;
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByRole("region", { name: "Review milestones" });
  fireEvent.click(screen.getByRole("button", { name: "Apply to draft" }));
  expect(view.sent(save)).toEqual([]);
  const progress = { ...empty.progress, milestones: [30, 60], near_end: 90, near_end_enabled: true };
  view.route(save, () => Response.json({ ...empty, revision: next, progress }));
  fireEvent.click(await screen.findByRole("button", { name: "Save alerts" }));
  await waitFor(() => expect(view.sent(save)).toEqual([{ ...edit(empty), progress }]));
});

test("the plate check event starts off, discloses sharing and requires Save alerts", async () => {
  const enabled = { ...selected, plate_check_enabled: true };
  const view = mount({
    [read]: () => Response.json(selected),
    [save]: () => Response.json({ ...enabled, revision: next }),
  });
  const { screen } = view;
  fireEvent.click(await screen.findByRole("button", { name: "Print events" }));
  const plate = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Possible plate obstruction" });
  expect(plate.checked).toBe(false);
  expect(
    view.document
      .getElementById(plate.getAttribute("aria-describedby") ?? "")
      ?.hasAttribute("data-plate-check-disclosure"),
  ).toBe(true);
  fireEvent.click(plate);
  await view.element.updateComplete;
  expect(view.sent(save)).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save alerts" }));
  await waitFor(() => expect(view.sent(save)).toEqual([edit(enabled)]));
  await waitFor(() => expect(screen.getByRole("status").dataset["state"]).toBe("saved"));
});

test("user visits never read either Admin resource", async () => {
  const view = mount({}, { session: user });
  await settle();
  expect(view.sent(read)).toEqual([]);
  expect(view.sent(list)).toEqual([]);
  expect(view.screen.queryByRole("region", { name: "Printer alerts" })).toBeNull();
});

test("missing policy support omits the contribution without reading Host recipients", async () => {
  const view = mount({ [read]: () => status(404) });
  await waitFor(() => expect(view.availability.at(-1)).toBe(false));
  expect(view.screen.queryByRole("region", { name: "Printer alerts" })).toBeNull();
  expect(view.sent(list)).toEqual([]);
});

test("an installed destination manager is linked through its ingress-prefixed bookmark", async () => {
  const ingressPath = "/api/hassio_ingress/fixture";
  const view = fixture(
    "printers-settings",
    element,
    {
      [`GET ${ingressPath}/api/printers/job-alerts`]: () => Response.json(empty),
      [`GET ${ingressPath}/api/settings/notifications`]: () => overview([]),
    },
    { ingressPath },
    [
      {
        id: "settings",
        apiBase: "/api/settings/",
        help: {
          index: "/index.json",
          label: "Settings",
          ids: ["settings.notifications"],
          settingsHelp: { notifications: "settings.notifications" },
        },
      },
    ],
  );
  const link = await view.screen.findByRole("link", { name: "Manage destinations" });
  expect(link.getAttribute("href")).toBe(`${ingressPath}/settings#notifications`);
  expect(view.screen.queryByRole("checkbox")).toBeNull();
});

test("a stale success response is not evidence that the edited policy was saved", async () => {
  const view = mount({ [save]: () => Response.json(empty) });
  fireEvent.click(await view.screen.findByRole("checkbox", { name: bench.name }));
  await view.element.updateComplete;
  fireEvent.click(view.screen.getByRole("button", { name: "Save alerts" }));
  expect((await view.screen.findByRole("alert")).dataset["error"]).toBe("unconfirmed");
  expect(view.screen.queryByRole("button", { name: "Save alerts" })).toBeNull();
});

test.each([
  { label: "disabled", row: { ...bench, enabled: false } },
  { label: "relink needed", row: { ...bench, needs_relink: true } },
  { label: "removed", row: null },
])("unavailable selections require explicit removal: $label", async ({ row }) => {
  const view = mount({
    [read]: () => Response.json(selected),
    [list]: () => overview(row ? [row] : []),
    [save]: () => Response.json({ ...empty, revision: next }),
  });
  const { screen } = view;
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("unavailable_recipient");
  if (row) {
    const box = screen.getByRole<HTMLInputElement>("checkbox", { name: row.name });
    expect(box.disabled).toBe(true);
    expect(box.checked).toBe(false);
  } else {
    expect(screen.queryByRole("checkbox")).toBeNull();
  }
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Save alerts" });
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: `Deselect ${row?.name ?? target.id}` }));
  await view.element.updateComplete;
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button);
  await waitFor(() => expect(view.sent(save)).toEqual([edit({ ...selected, destinations: [] })]));
});

test("disable then re-enable never silently replaces the selected revision, even in an open draft", async () => {
  const view = mount({ [read]: () => Response.json(selected) });
  const { screen } = view;
  const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: bench.name });
  expect(box.checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Print events" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "Print failed" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  const refresh = () => view.document.defaultView?.dispatchEvent(new Event("focus"));
  view.route(list, () => overview([{ ...bench, enabled: false, revision }]));
  refresh();
  await screen.findByRole("alert");
  expect(box.checked).toBe(false);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Save alerts" });
  expect(button.disabled).toBe(true);
  view.route(list, () => overview([{ ...bench, revision: target.id }]));
  refresh();
  await settle();
  expect(box.checked).toBe(false);
  expect(box.disabled).toBe(true);
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Deselect Bench alerts" }));
  await view.element.updateComplete;
  expect(box.disabled).toBe(false);
  expect(box.checked).toBe(false);
  fireEvent.click(box);
  await view.element.updateComplete;
  fireEvent.click(button);
  await waitFor(() =>
    expect(view.sent(save)).toEqual([
      {
        ...edit(selected),
        destinations: [{ ...target, revision: target.id }],
        failed: "{printer} stopped before finishing.",
      },
    ]),
  );
});

test("the sixteenth exact selection blocks only further opt-ins", async () => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    ...bench,
    name: `Room ${i}`,
    id: `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`,
  }));
  const view = mount({ [list]: () => overview(rows) });
  const boxes = await view.screen.findAllByRole<HTMLInputElement>("checkbox");
  expect(boxes).toHaveLength(17);
  for (const box of boxes.slice(0, 16)) {
    fireEvent.click(box);
    await view.element.updateComplete;
  }
  expect(boxes.filter((box) => box.checked)).toHaveLength(16);
  expect(boxes.filter((box) => box.disabled)).toEqual(boxes.slice(16));
  fireEvent.click(view.screen.getByRole("checkbox", { name: "Room 2" }));
  await view.element.updateComplete;
  expect(boxes.filter((box) => box.disabled)).toHaveLength(0);
  expect(view.sent(save)).toEqual([]);
});

test("duplicate labels cannot transfer a selection to another destination", async () => {
  const view = mount({
    [read]: () => Response.json(selected),
    [list]: () =>
      overview([
        { ...bench, id: revision },
        { ...bench, enabled: false },
      ]),
  });
  const replacement = await view.screen.findByRole<HTMLInputElement>("checkbox", {
    name: `${bench.name} (${revision})`,
  });
  expect(replacement.checked).toBe(false);
  fireEvent.click(view.screen.getByRole("button", { name: `Deselect ${bench.name} (${bench.id})` }));
  await view.element.updateComplete;
  expect(replacement.checked).toBe(false);
  fireEvent.click(replacement);
  await view.element.updateComplete;
  fireEvent.click(view.screen.getByRole("button", { name: "Save alerts" }));
  await waitFor(() =>
    expect(view.sent(save)).toEqual([{ ...edit(selected), destinations: [{ ...target, id: revision }] }]),
  );
});

test("only valid UTF-8 templates enable saving, and disabling one event leaves the others alone", async () => {
  const view = mount({ [read]: () => Response.json({ ...selected, failed: "Failed", finished: "Done" }) });
  const { screen } = view;
  fireEvent.click(await screen.findByRole("button", { name: "Message templates" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print finished" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  for (const value of ["  ", "{printer} {printer}", "{job}", "{", "text}", "control\u007f", "a\nb", "é".repeat(257)]) {
    fireEvent.input(input, { target: { value } });
    await view.element.updateComplete;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").dataset["error"]).toBe("invalid_template");
  }
  const preview = screen.getByRole<HTMLButtonElement>("button", { name: "Preview" });
  expect(preview.disabled).toBe(true);
  const value = "é".repeat(256);
  fireEvent.input(input, { target: { value } });
  await view.element.updateComplete;
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(preview);
  fireEvent.click(await screen.findByRole("button", { name: "Apply to draft" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print events" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "Print started" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save alerts" }));
  await waitFor(() =>
    expect(view.sent(save)).toEqual([{ ...edit(selected), started: null, failed: "Failed", finished: value }]),
  );
});

test.each([
  [read, () => Response.json({ ...empty, revision: "private" })],
  [read, () => Response.json({ ...selected, destinations: [target, target] })],
  [read, () => Response.json({ ...selected, started: "{job}" })],
  [list, () => Response.json({ error: "private" }, { status: 503 })],
  [list, () => overview([{ ...bench, revision: "private" }])],
  [list, () => overview([{ ...bench, name: " " }])],
  [list, () => overview([{ ...bench, provider: "private" }])],
  [list, () => overview([{ ...bench, enabled: "true" }])],
  [list, () => overview([{ ...bench, needs_relink: null }])],
  [list, () => overview([null])],
  [list, () => Response.json({})],
] as const)(
  "unavailable or malformed %s never exposes raw responses or an editable default",
  async (endpoint, fail) => {
    const view = mount({ [endpoint]: fail });
    expect((await view.screen.findByRole("alert")).dataset["error"]).toBe("read_failed");
    expect(view.element.textContent).not.toContain("private"); // allow-text-assert: untrusted response data is absent
    expect(view.screen.queryByRole("button", { name: "Save alerts" })).toBeNull();
    view.route(read, () => Response.json(selected));
    view.route(list, () => overview([bench]));
    fireEvent.click(view.screen.getByRole("button", { name: "Reload alerts" }));
    expect((await view.screen.findByRole<HTMLInputElement>("checkbox", { name: bench.name })).checked).toBe(true);
    expect(view.sent(save)).toEqual([]);
  },
);

test.each([read, list, save])("losing Admin access on %s removes the entire editor", async (endpoint) => {
  const view = mount({ [endpoint]: () => status(403) });
  if (endpoint === save) {
    fireEvent.click(await view.screen.findByRole("checkbox", { name: bench.name }));
    await view.element.updateComplete;
    fireEvent.click(view.screen.getByRole("button", { name: "Save alerts" }));
  }
  await waitFor(() => expect(view.availability.at(-1)).toBe(false));
  expect(view.screen.queryByRole("region", { name: "Printer alerts" })).toBeNull();
  expect(view.screen.queryByRole("region", { name: "Destinations" })).toBeNull();
});

test("a previous Admin's pending save cannot repopulate a User visit", async () => {
  const pending = Promise.withResolvers<Response>();
  const view = mount({ [save]: () => pending.promise });
  fireEvent.click(await view.screen.findByRole("checkbox", { name: bench.name }));
  await view.element.updateComplete;
  const button = view.screen.getByRole<HTMLButtonElement>("button", { name: "Save alerts" });
  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  view.runtime.setSession(user);
  view.element.settings = { ...view.settings, session: user };
  pending.resolve(Response.json({ ...selected, revision: next }));
  await settle();
  expect(view.screen.queryByRole("region", { name: "Printer alerts" })).toBeNull();
  expect(view.screen.queryByRole("checkbox")).toBeNull();
  expect(view.sent(save)).toEqual([{ ...edit(empty), destinations: [target] }]);
});

test.each([
  [409, "conflict"],
  [503, "unconfirmed"],
  [200, "unconfirmed"],
  [422, "invalid"],
] as const)("a %i response never replays the draft or shows the raw error payload", async (code, error) => {
  const view = mount({ [save]: () => Response.json({ error: "private" }, { status: code }) });
  fireEvent.click(await view.screen.findByRole("checkbox", { name: bench.name }));
  await view.element.updateComplete;
  fireEvent.click(view.screen.getByRole("button", { name: "Save alerts" }));
  expect((await view.screen.findByRole("alert")).dataset["error"]).toBe(error);
  expect(view.element.textContent).not.toContain("private"); // allow-text-assert: private refusal details are absent
  view.route(read, () => Response.json({ ...empty, revision: next, failed: "Failed" }));
  fireEvent.click(view.screen.getByRole("button", { name: code === 422 ? "Discard and reload" : "Reload alerts" }));
  const box = await view.screen.findByRole<HTMLInputElement>("checkbox", { name: bench.name });
  await waitFor(() => expect(box.disabled).toBe(false));
  expect(box.checked).toBe(false);
  fireEvent.click(view.screen.getByRole("button", { name: "Message templates" }));
  fireEvent.click(await view.screen.findByRole("button", { name: "Print failed" }));
  expect((await view.screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" })).value).toBe("Failed");
  expect(view.sent(save)).toEqual([{ ...edit(empty), destinations: [target] }]);
});

test("a preview can be revised or canceled without replacing the prior draft", async () => {
  const view = mount({ [read]: () => Response.json(selected) });
  const { screen } = view;
  fireEvent.click(await screen.findByRole("button", { name: "Print events" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print started" }));
  fireEvent.input(await screen.findByRole("textbox"), { target: { value: "Not saved" } });
  await view.element.updateComplete;
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const field = await screen.findByRole<HTMLTextAreaElement>("textbox");
  expect(field.value).toBe("Not saved");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print started" }));
  expect((await screen.findByRole<HTMLTextAreaElement>("textbox")).value).toBe("S/{printer}");
  view.route(read, () => Response.json({ ...empty, revision: next }));
  view.document.defaultView?.dispatchEvent(new Event("focus"));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("conflict");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(view.sent(save)).toEqual([]);
});

test("an expired session clears recipient data and requests sign-in without the bookmark fragment", async () => {
  const pending = Promise.withResolvers<Response>();
  const view = mount({ [list]: () => pending.promise });
  const frame = view.document.defaultView;
  if (!frame) throw new Error("Missing window");
  frame.history.replaceState(null, "", "about:/settings#printer-alerts");
  using assign = spyOn(frame.location, "assign").mockImplementation(() => {});
  pending.resolve(status(401));
  await waitFor(() => expect(assign.mock.calls).toEqual([["/login?next=%2Fsettings"]]));
  expect(view.screen.queryByRole("region", { name: "Printer alerts" })).toBeNull();
});

test("a new grant version discards the old Admin's template before the pane receives its new session", async () => {
  const view = mount({ [read]: () => Response.json(selected) });
  const { screen } = view;
  fireEvent.click(await screen.findByRole("button", { name: "Message templates" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print started" }));
  fireEvent.input(await screen.findByRole("textbox"), { target: { value: "Private draft" } });
  await view.element.updateComplete;
  const session = { epoch: 1, access: { role: "admin", profile: "fixture", version: 1 } } as const;
  view.runtime.setSession(session);
  await settle();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("region", { name: "Destinations" })).toBeNull();
  view.element.settings = { ...view.settings, session };
  fireEvent.click(await screen.findByRole("button", { name: "Message templates" }));
  fireEvent.click(await screen.findByRole("button", { name: "Print started" }));
  expect((await screen.findByRole<HTMLTextAreaElement>("textbox")).value).toBe("S/{printer}");
});
