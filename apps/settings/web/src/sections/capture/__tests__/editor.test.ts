import { afterEach, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import { record } from "../../sign-in/session";
import {
  alert,
  binding,
  channel,
  cleanup,
  click,
  empty,
  enter,
  get,
  open,
  post,
  preview,
  select,
  series,
  shared,
  state,
} from "./fixture";

afterEach(cleanup);

test("editing one profile preserves opaque fields, overrides, assignments and unrelated cells through review and save", async () => {
  const rules = ["one", "two"].map((rule) => ({ ...channel.rules[0], rule }));
  const { api, previews, saves } = open({ ...shared, channels: [{ ...channel, rules }] });
  const change = {
    phase: "print",
    purpose: "detector",
    before: { sampling: "off", origin: "workshop" },
    after: { sampling: "on_change", origin: { profile: "bench" } },
    rules: ["one", "two"].map((rule) => ({ rule, binding, before: "disabled", after: "sufficient" })),
  };
  const impacts = [{ series, bindings: [binding], changes: [change, { ...change, phase: "idle" }] }];
  const preserved = ["print", "idle", "pause"].map((phase) => ({
    series,
    phase,
    purpose: "history",
    sampling: "off",
    origin: "device",
  }));
  api.route(post, { body: { ...preview, impacts, preserved } });
  await click("Bench");
  enter("Profile name", "Renamed");
  await select("Printing", "Graph history", "On change", "Keep change", "Back", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  const status = screen.getByRole("status");
  expect(status.dataset["channels"]).toBe("1");
  expect(status.dataset["preserved"]).toBe("3");
  expect(screen.getByRole("alert").dataset["rules"]).toBe("2");
  const inputs = screen.getAllByRole("group", { name: "one" });
  expect(inputs).toHaveLength(2);
  expect(new Set(inputs.map((input) => input.getAttribute("aria-describedby"))).size).toBe(2);
  const edit = {
    ...shared.edit,
    profiles: [
      {
        id: "bench",
        name: "Renamed",
        limits: { readings: 42 },
        schedule: [
          { phase: "idle", purpose: "archive", sampling: "off" },
          { phase: "print", purpose: "history", sampling: "on_change" },
        ],
      },
      shared.edit.profiles[1],
    ],
  };
  expect(previews()).toEqual([edit]);
  expect(saves()).toEqual([]);
  api.route(get, { body: { ...shared, edit: { ...edit, revision: "v2" } } });
  await click("Apply change");
  await state("saved");
  expect(saves()).toEqual([edit]);
  expect(screen.getByRole("button", { name: "Renamed" }).hasAttribute("disabled")).toBe(false);
  expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
});

test("an explicit Off can be removed to follow workshop changes without resetting another purpose", async () => {
  const { previews } = open(shared);
  await select("Bench", "Idle", "Archive input");
  expect(screen.getByRole("button", { name: "Off", pressed: true }).hasAttribute("disabled")).toBe(false);
  await select(
    "Inherit",
    "Keep change",
    "Ordered automation input",
    "Every received reading",
    "Keep change",
    "Back",
    "Review changes",
  );
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()).toMatchObject([
    {
      profiles: [
        { id: "bench", schedule: [{ phase: "idle", purpose: "detector", sampling: "full" }] },
        { id: "other" },
      ],
    },
  ]);
});

test("first use creates an unassigned custom profile with a stable UUID, preserving the draft on cancelled review", async () => {
  const { previews, saves } = open();
  await state("empty");
  await select("New profile", "Custom");
  await alert("name");
  expect(screen.getByRole("textbox").getAttribute("aria-invalid")).toBe("true");
  enter("Profile name", "  Desk ");
  await select("Custom", "Idle", "Pre-event", "Off", "Keep change", "Back", "Review changes");
  await click("Cancel");
  expect(saves()).toEqual([]);
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Profile name" });
  expect(name.value).toBe("  Desk ");
  enter("Profile name", "Desk 2");
  await select("Review changes", "Apply change");
  await state("saved");
  const first = previews()[0];
  if (!record(first) || !Array.isArray(first["profiles"])) throw new Error("Missing profile");
  const id: unknown = first["profiles"][0].id;
  if (typeof id !== "string") throw new Error("Missing profile ID");
  const bytes = Buffer.from(id.replaceAll("-", ""), "hex");
  expect(bytes.length).toBe(16);
  expect(bytes.readUInt8(6) >> 4).toBe(4);
  expect(bytes.readUInt8(8) >> 6).toBe(2);
  const profile = { id, name: "Desk", schedule: [{ phase: "idle", purpose: "pre_event", sampling: "off" }] };
  expect(previews()).toEqual([
    { ...empty.edit, profiles: [profile] },
    { ...empty.edit, profiles: [{ ...profile, name: "Desk 2" }] },
  ]);
  expect(saves()).toEqual([previews()[1]]);
});

test("a first-use preset uses the server schedule and needs a name, even when chosen directly", async () => {
  const { previews } = open();
  await select("Diagnostics", "Review changes");
  await alert("name");
  expect(previews()).toEqual([]);
  enter("Profile name", "Logs");
  await select("Printing", "Graph history");
  expect(screen.getByRole("button", { name: "Every received reading", pressed: true }).hasAttribute("disabled")).toBe(
    false,
  );
  await select("Off", "Cancel", "Back", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()).toMatchObject([
    { profiles: [{ name: "Logs", schedule: [{ phase: "print", purpose: "history", sampling: "full" }] }] },
  ]);
});

test("only whole, positive u32 intervals enter a workshop review", async () => {
  const { previews } = open();
  await select("Workshop defaults", "Printing", "Graph history", "Interval");
  for (const value of ["0", "1.5", "4294967296", "-1", "1e2", ""]) {
    enter("Interval (seconds)", value);
    await click("Keep change");
    await alert("interval");
    expect(screen.getByRole("textbox").getAttribute("aria-invalid")).toBe("true");
  }
  expect(previews()).toEqual([]);
  enter("Interval (seconds)", "4294967295");
  await select("Keep change", "Graph history");
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("4294967295");
  await select("Cancel", "Back", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()).toEqual([
    { ...empty.edit, workshop: [{ phase: "print", purpose: "history", sampling: { interval_seconds: 4294967295 } }] },
  ]);
});

test("workshop unset removes the cell; cancelling the editor leaves the saved interval intact", async () => {
  const { previews, saves } = open(shared);
  await select("Workshop defaults", "Idle", "Archive input", "Unset", "Keep change", "Back", "Review changes");
  await click("Cancel");
  await click("Cancel");
  expect(previews()).toEqual([{ ...shared.edit, workshop: [] }]);
  await select("Workshop defaults", "Idle", "Archive input");
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("20");
  await select("Keep change", "Back");
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review changes" }).disabled).toBe(true),
  );
  expect(saves()).toEqual([]);
});
