import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { cleanupProjectsFixture, member } from "../../../screen/__tests__/fixture";
import type { ProjectOrganization } from "../../../screen/project-organization";
import { detail, fixture, project } from "./fixture";

afterEach(cleanupProjectsFixture);

const organizationPath = `${detail}/organization`;
const write = `PATCH ${organizationPath}`;

test("choosing and clearing a stage updates only that field on a project whose files cannot be moved", async () => {
  const organization: ProjectOrganization = { stage: "design", priority: "high", status: "active" };
  const record = { ...project, can_move: false, organization };
  const { ui, sent, route } = fixture({ record });
  const confirm = Promise.withResolvers<void>();
  const ready: ProjectOrganization = { ...organization, stage: "ready" };
  route(write, async () => {
    await confirm.promise;
    route(`GET ${detail}`, { body: { ...record, organization: ready } });
    return { body: ready };
  });
  const details = within(await ui.findByRole("region", { name: "Project details" }));
  const stage = details.getByRole("combobox", { name: "Stage" });
  const priority = details.getByRole("combobox", { name: "Priority" });
  expect(stage).toHaveProperty("value", "design");
  expect(priority).toHaveProperty("value", "high");
  fireEvent.change(stage, { target: { value: "ready" } });
  await waitFor(() => expect(stage).toHaveProperty("disabled", true));
  confirm.resolve();
  await waitFor(() => expect(stage).toHaveProperty("disabled", false));
  expect(stage).toHaveProperty("value", "ready");
  expect(sent("PATCH", organizationPath).map(({ body }) => body)).toEqual([{ field: "stage", value: "ready" }]);

  const cleared = { ...organization, stage: null };
  route(write, () => {
    route(`GET ${detail}`, { body: { ...record, organization: cleared } });
    return { body: cleared };
  });
  fireEvent.change(stage, { target: { value: "" } });
  await waitFor(() => expect(sent("PATCH", organizationPath)).toHaveLength(2));
  expect(sent("PATCH", organizationPath)[1]?.body).toEqual({ field: "stage", value: null });
  await waitFor(() => expect(stage).toHaveProperty("disabled", false));
  expect(stage).toHaveProperty("value", "");
  expect(priority).toHaveProperty("value", "high");
});

test("completing and reopening leaves Ready and High in place and transfers focus to Status", async () => {
  const organization: ProjectOrganization = { stage: "ready", priority: "high", status: "active" };
  const { ui, route, sent } = fixture({ record: { ...project, organization } });
  const completed = { ...organization, status: "completed" };
  route(write, () => {
    route(`GET ${detail}`, { body: { ...project, organization: completed } });
    return { body: completed };
  });
  const details = within(await ui.findByRole("region", { name: "Project details" }));
  const complete = details.getByRole("button", { name: "Complete" });
  const status = details.getByRole("status", { name: "Status" });
  complete.focus();
  fireEvent.click(complete);
  const reopen = await details.findByRole("button", { name: "Reopen" });
  expect(status.getAttribute("data-status")).toBe("completed");
  expect(document.activeElement).toBe(status);
  route(write, () => {
    route(`GET ${detail}`, { body: { ...project, organization } });
    return { body: organization };
  });
  await waitFor(() => expect(reopen.getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(reopen);
  await details.findByRole("button", { name: "Set aside" });
  expect(status.getAttribute("data-status")).toBe("active");
  expect(details.getByRole("combobox", { name: "Stage" })).toHaveProperty("value", "ready");
  expect(details.getByRole("combobox", { name: "Priority" })).toHaveProperty("value", "high");
  expect(sent("PATCH", organizationPath).map(({ body }) => body)).toEqual([
    { field: "status", value: "completed" },
    { field: "status", value: "active" },
  ]);
});

test("an unconfirmed priority change restores the saved choice and can be tried again", async () => {
  const { ui, route } = fixture({
    routes: { [write]: { body: { ...project.organization, priority: "low" } } },
  });
  const details = within(await ui.findByRole("region", { name: "Project details" }));
  const priority = details.getByRole("combobox", { name: "Priority" });
  fireEvent.change(priority, { target: { value: "high" } });
  const error = await details.findByRole("alert");
  expect(error.getAttribute("data-error")).toBe("organization_save_failed");
  expect(priority).toHaveProperty("value", "normal");
  const saved = { ...project.organization, priority: "high" };
  route(write, () => {
    route(`GET ${detail}`, { body: { ...project, organization: saved } });
    return { body: saved };
  });
  fireEvent.change(priority, { target: { value: "high" } });
  await waitFor(() => expect(priority).toHaveProperty("disabled", false));
  expect(details.queryByRole("alert")).toBeNull();
  expect(priority).toHaveProperty("value", "high");
});

test("a late save from a previous profile does not replace the verified project", async () => {
  const response = Promise.withResolvers<{ body: ProjectOrganization }>();
  const { runtime, ui, route, sent } = fixture({ routes: { [write]: () => response.promise } });
  const details = within(await ui.findByRole("region", { name: "Project details" }));
  fireEvent.change(details.getByRole("combobox", { name: "Priority" }), { target: { value: "high" } });
  await waitFor(() => expect(sent("PATCH", organizationPath)).toHaveLength(1));
  route(`GET ${detail}`, { body: { ...project, organization: { ...project.organization, priority: "low" } } });
  runtime.setSession({
    epoch: 2,
    access: { ...member.access, role: "member", profile: "bob", version: 1, printer_ids: null },
  });
  response.resolve({ body: { ...project.organization, priority: "high" } });
  const verified = await waitFor(() => {
    const current = within(ui.getByRole("region", { name: "Project details" }));
    expect(current.getByRole("combobox", { name: "Priority" })).toHaveProperty("value", "low");
    return current;
  });
  expect(verified.queryByRole("alert")).toBeNull();
});
