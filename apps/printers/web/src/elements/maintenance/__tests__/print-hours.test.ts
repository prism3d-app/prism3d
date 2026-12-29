import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { PrintHours } from "../api";
import { admin, answer, atlas, mount, unavailableHours, user } from "./fixture";

const path = "/api/printers/maintenance";
const writePath = "/api/printers/atlas/maintenance-hours";
const formName = { name: "Print hours for Atlas" };
const cardName = { name: "Print hours" };
const reported: PrintHours = {
  ...unavailableHours,
  source: "reported",
  resettable: true,
  seconds: 1_123_200,
  reported_seconds: 1_123_200,
  reported_at: "2024-03-01T12:01:00Z",
};
const manual: PrintHours = {
  ...reported,
  source: "manual",
  partial: true,
  seconds: 1_486_800,
  baseline_seconds: 1_440_000,
  baseline_at: "2024-02-20T12:00:00Z",
  baseline_by: "grace",
};

function response(hours: PrintHours) {
  return answer([], [], [{ ...atlas, print_hours: hours }]);
}

test("a User sees the whole printer's last reading without an action to change it", async () => {
  const { screen } = mount(() => response(reported), { session: user, printer: atlas.id });
  const card = await screen.findByRole("region", cardName);
  expect(card.getAttribute("data-hours-source")).toBe("reported");
  expect(card.querySelector("data")?.getAttribute("value")).toBe("312");
  expect(card.querySelector("time")?.getAttribute("datetime")).toBe("2024-03-01T12:01:00Z");
  expect(Boolean(card.querySelector('[data-hours-note="resettable"]')?.textContent?.trim())).toBe(true);
  expect(within(card).queryByRole("button")).toBeNull();
});

test("an observed-only total is explicitly partial and has no fabricated report time", async () => {
  const observed: PrintHours = { ...unavailableHours, source: "observed", partial: true, seconds: 5_400 };
  const { screen } = mount(() => response(observed), { session: user, printer: atlas.id });
  const card = await screen.findByRole("region", cardName);
  expect(card.getAttribute("data-hours-source")).toBe("observed");
  expect(card.querySelector("data")?.getAttribute("value")).toBe("1.5");
  const warning = card.querySelector('[data-hours-note="partial"]');
  expect(Boolean(warning?.textContent?.trim())).toBe(true);
  expect(card.querySelector("time")).toBeNull();
});

test("an Admin can retry entering starting hours after losing the connection", async () => {
  let saved = unavailableHours;
  let disconnected = true;
  const { screen, node } = mount(
    (url, init) => {
      if (url === path) return response(saved);
      if (url !== writePath || init.method !== "PUT") return new Response(null, { status: 404 });
      if (disconnected) throw new Error("Disconnected");
      expect(new Headers(init.headers).get("X-Prism3D-If-Maintenance-Access")).toBe("grace:2");
      expect(JSON.parse(String(init.body))).toEqual({ source: "manual", seconds: 1_488_600 });
      saved = { ...manual, seconds: 1_488_600, reported_seconds: null, reported_at: null, resettable: false };
      return new Response(null, { status: 204 });
    },
    { session: admin, printer: atlas.id },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Enter hours" }));
  const form = within(await screen.findByRole("form", formName));
  expect(node.ownerDocument.activeElement).toBe(form.getByRole("heading"));
  const field = form.getByRole<HTMLInputElement>("spinbutton", { name: "Print hours so far" });
  fireEvent.input(field, { target: { value: "413.5" } });
  const save = form.getByRole("button", { name: "Save print hours" });
  fireEvent.click(save);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("failed");
  expect(field.value).toBe("413.5");
  disconnected = false;
  fireEvent.click(save);
  const card = await screen.findByRole("region", cardName);
  await waitFor(() => expect(card.getAttribute("data-hours-source")).toBe("manual"));
  expect(card.querySelector("data")?.getAttribute("value")).toBe("413.5");
  expect(node.ownerDocument.activeElement).toBe(within(card).getByRole("button", { name: "Correct" }));
});

test("using the printer’s number again restores the retained report instead of submitting the manual value", async () => {
  let saved = manual;
  const { screen, node } = mount(
    (url, init) => {
      if (url === path) return response(saved);
      if (url !== writePath || init.method !== "PUT") return new Response(null, { status: 404 });
      expect(JSON.parse(String(init.body))).toEqual({ source: "reported" });
      saved = reported;
      return new Response(null, { status: 204 });
    },
    { session: admin, printer: atlas.id },
  );
  const card = await screen.findByRole("region", cardName);
  expect(card.querySelector("time")?.getAttribute("datetime")).toBe("2024-02-20T12:00:00Z");
  fireEvent.click(within(card).getByRole("button", { name: "Correct" }));
  const form = within(await screen.findByRole("form", formName));
  expect(form.getByRole<HTMLInputElement>("spinbutton", { name: "Print hours so far" }).value).toBe("413");
  fireEvent.click(form.getByRole("radio", { name: "Use the printer’s number" }));
  await node.updateComplete;
  expect(form.queryByRole("spinbutton", { name: "Print hours so far" })).toBeNull();
  fireEvent.click(form.getByRole("button", { name: "Save print hours" }));
  const restored = await screen.findByRole("region", cardName);
  await waitFor(() => expect(restored.getAttribute("data-hours-source")).toBe("reported"));
});

test("canceling a manual override returns focus to Correct without replacing the report", async () => {
  const { screen, node } = mount(() => response(reported), { session: admin, printer: atlas.id });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const form = within(await screen.findByRole("form", formName));
  fireEvent.click(form.getByRole("radio", { name: "Use my number" }));
  const field = await form.findByRole("spinbutton", { name: "Print hours so far" });
  fireEvent.input(field, { target: { value: "28.5" } });
  fireEvent.click(form.getByRole("button", { name: "Cancel" }));
  const card = await screen.findByRole("region", cardName);
  expect(card.querySelector("data")?.getAttribute("value")).toBe("312");
  expect(node.ownerDocument.activeElement).toBe(within(card).getByRole("button", { name: "Correct" }));
});

test("a rejected correction after printer access changes removes the draft and the old total", async () => {
  const { screen } = mount((url) => (url === path ? response(reported) : new Response(null, { status: 409 })), {
    session: admin,
    printer: atlas.id,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const form = within(await screen.findByRole("form", formName));
  fireEvent.click(form.getByRole("button", { name: "Save print hours" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("maintenance_access_changed");
  expect(screen.queryByRole("form", formName)).toBeNull();
  expect(screen.queryByRole("region", cardName)).toBeNull();
});
