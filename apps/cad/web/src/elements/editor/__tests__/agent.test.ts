import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { depthOptions } from "../../../agent/depth-edit";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EngineFailure } from "../../../engine/engine";
import {
  anotherSession,
  command,
  compose,
  done,
  fixture,
  frame,
  profile,
  prompt,
  provider,
  reply,
  source,
  streaming,
  submit,
} from "./agent-fixture";

test("the depth command cannot affect a solid named by another step", () => {
  expect(depthOptions(source).map(({ step }) => step.id)).toEqual(["s_solid"]);
  const next = {
    id: "s_cut",
    type: "extrude",
    version: 4,
    name: "Later cut",
    madeBy: "person",
    enabled: true,
    input: { ...command.input, target: { kind: "body", body: "s_solid/1" } },
  } as const;
  expect(depthOptions({ ...source, steps: [...source.steps, next] })).toEqual([]);
});

test("an unbuildable proposal is refused before it can enter history", async () => {
  class RefusesDepth extends OtherEngine {
    override extrude(...given: Parameters<OtherEngine["extrude"]>) {
      if (given[2] === 7) throw new EngineFailure("impossible");
      return super.extrude(...given);
    }
  }
  const f = await fixture({ engine: new RefusesDepth() });
  await submit(f, await compose(f));
  await f.ui.findByText(/CAD refused the proposed depth edit/);
  expect(f.open.shown.state.design).toEqual(source);
  expect(f.open.shown.canUndo).toBe(false);
  expect(f.open.drawing.bodies).toHaveLength(1);
});

test("one disclosed request locks edits, streams text, then changes the same depth as the editor and has ordinary Undo", async () => {
  const stream = streaming();
  const f = await fixture({ answer: () => stream.response });
  const { open, ui, editor, calls } = f;
  const button = await compose(f);
  expect(ui.getByText("What is sent")).toBeTruthy();
  expect(ui.getByText(/http:\/\/fixture.invalid\/v1\. No other design data/)).toBeTruthy();
  expect(calls).toHaveLength(0);
  await submit(f, button);
  const [request] = calls;
  expect(request?.credentials).toBe("same-origin");
  const text = [
    "Suggest only one depth edit to the selected one-sided New body Extrude. If the request is not for that edit, answer without a tool.",
    `Use cad_command with ${JSON.stringify({ ...command, input: { profile, distance: "<positive length with units>" } })}. Keep the step and profile unchanged.`,
    `Selected Extrude: ${JSON.stringify({ step: command.step, name: "Block", profile, depthMm: 4, units: "mm" })}`,
    `User message: ${prompt}`,
  ].join("\n");
  expect(JSON.parse(String(request?.body))).toEqual({
    provider: provider.id,
    revision: provider.updated_at,
    model: "fixture-v1",
    messages: [{ role: "user", text, images: [] }],
  });
  expect(open.state).toBe("working");
  expect(await open.run({ type: "design.units", units: "in" })).toBeUndefined();
  open.undo();
  open.redo();
  expect(open.shown.state.number).toBe(1);
  const chunk = frame({ type: "text", text: "I can change the depth." });
  await stream.write(chunk.slice(0, -1));
  await stream.write(chunk.slice(-1));
  expect(await ui.findByText("I can change the depth.")).toBeTruthy();
  expect(open.shown.state.design).toEqual(source);
  await stream.write(frame(done()));
  await stream.end();
  await waitFor(() => expect(open.shown.view?.number).toBe(2));
  expect(await ui.findByText("Block · Edited by Agent")).toBeTruthy();
  expect(within(ui.getByRole("complementary", { name: "Steps" })).getByText("Edited by Agent")).toBeTruthy();
  expect(ui.getByText("Usage · 19 input / 7 output tokens")).toBeTruthy();
  expect(ui.queryByText(/do-not-display/)).toBeNull();
  const review = ui.getByText("Review change").closest("details");
  if (!review) throw new Error("Expected a disclosure for the changed step");
  review.open = true;
  fireEvent(review, new Event("toggle"));
  expect(document.activeElement).toBe(ui.getByText("Extrude depth: 4 mm → 7 mm"));
  const applied = open.shown.state.design;
  const measure = await open.measure(2, [{ body: "s_solid/1", kind: "body", index: 0 }]);
  expect(measure?.kind === "body" && measure.sizeMm[2]).toBeCloseTo(7, 6);
  fireEvent.click(ui.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.shown.state.design).toEqual(source));
  expect(await ui.findByText("Block · Undone")).toBeTruthy();
  expect(ui.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
  fireEvent.click(ui.getByRole("button", { name: "Redo" }));
  await waitFor(() => expect(open.shown.state.agentEdited).toEqual(["s_solid"]));
  fireEvent.click(ui.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.shown.view?.number).toBe(5));
  fireEvent.click(ui.getByRole("button", { name: "Block" }));
  await editor.updateComplete;
  const depth = ui.getByLabelText("Depth");
  fireEvent.input(depth, { target: { value: "7 mm" } });
  fireEvent.submit(ui.getByRole("form", { name: "Extrude" }));
  await waitFor(() => expect(open.shown.state.design).toEqual(applied));
  expect(open.shown.state.agentEdited).toBeUndefined();
  expect(calls).toHaveLength(1);
});

test("Stop aborts an open POST stream and releases the lock without a history edit", async () => {
  const stream = streaming();
  const f = await fixture({ answer: () => stream.response });
  expect(await f.open.run({ type: "design.units", units: "in" })).toEqual({ ok: true, value: [] });
  await waitFor(() => expect(f.open.operationRevision()?.number).toBe(2));
  await submit(f, await compose(f));
  await stream.write(frame({ type: "text", text: "Still working." }));
  await f.ui.findByText("Still working.");
  const undo = f.ui.getByRole<HTMLButtonElement>("button", { name: "Undo" });
  expect(undo.disabled).toBe(true);
  f.open.undo();
  fireEvent.click(f.ui.getByRole("button", { name: "Stop" }));
  await stream.cancelled;
  expect(f.calls[0]?.signal?.aborted).toBe(true);
  expect(f.open.shown.state.number).toBe(2);
  expect(f.open.state).toBe("open");
  await waitFor(() => expect(undo.disabled).toBe(false));
  fireEvent.click(undo);
  await waitFor(() => expect(f.open.shown.state.design).toEqual(source));
  expect(f.calls).toHaveLength(1);
});

test.each(["stop", "access", "close", "worker fault"] as const)(
  "%s discards a proposal even if the transport ignores abort",
  async (reason) => {
    const result = Promise.withResolvers<Response>();
    const f = await fixture({ answer: () => result.promise });
    await submit(f, await compose(f));
    if (reason === "stop") fireEvent.click(f.ui.getByRole("button", { name: "Stop" }));
    if (reason === "access") f.runtime.setSession(anotherSession);
    if (reason === "close") f.runtime.openWork.close(f.open);
    if (reason === "worker fault") f.worker.break();
    expect(f.calls[0]?.signal?.aborted).toBe(true);
    result.resolve(reply(done()));
    await result.promise;
    await f.editor.updateComplete;
    expect(f.open.agent.busy).toBe(false);
    expect(f.open.shown.state.number).toBe(1);
    expect(f.open.shown.canUndo).toBe(false);
    expect(f.calls).toHaveLength(1);
  },
);

test.each([
  ["a measurement", done({}, "cad_measure")],
  ["a group", done({ type: "group", commands: [command] })],
  ["another step", done({ ...command, step: "s_base" })],
  ["a rename", done({ ...command, name: "Not this" })],
  ["a bypass", done({ ...command, allowBroken: true })],
  ["a different sketch", done({ ...command, input: { ...command.input, profile: { ...profile, step: "s_else" } } })],
  ["a cut", done({ ...command, input: { ...command.input, target: { kind: "body", body: "s_solid/1" } } })],
  ["an invalid depth", done({ ...command, input: { ...command.input, distance: "-7 mm" } })],
  ["an unchanged depth", done({ ...command, input: { ...command.input, distance: "0.4 cm" } })],
  ["a provider refusal", { type: "error", code: "refused" }],
  ["EOF without done", { type: "text", text: "This reply was cut off." }],
])("refuses %s without edit or retry", async (_name, update) => {
  const f = await fixture({ answer: () => reply(update) });
  await submit(f, await compose(f));
  const panel = within(f.ui.getByRole("complementary", { name: "Agent" }));
  expect(await panel.findByRole("alert")).toBeTruthy();
  expect(f.open.shown.state.design).toEqual(source);
  expect(f.open.shown.canUndo).toBe(false);
  expect(f.open.agent.busy).toBe(false);
  expect(f.calls).toHaveLength(1);
});

test.each([
  [401, "access_lost"],
  [404, "provider_unavailable"],
  [409, "provider_changed"],
])("a Host %s has a clear refusal and no fallback", async (status, code) => {
  const f = await fixture({ answer: () => Response.json({ code, error: "private upstream text" }, { status }) });
  await submit(f, await compose(f));
  await waitFor(() => expect(f.open.agent.state).toMatchObject({ status: "refused", code }));
  expect(f.ui.queryByText(/private upstream text/)).toBeNull();
  expect(f.open.shown.state.number).toBe(1);
  expect(f.calls).toHaveLength(1);
});

test("a completed text-only reply releases the lock and has no usage or undo entry", async () => {
  const f = await fixture({ answer: () => reply({ type: "done", call: null, usage: null }) });
  await submit(f, await compose(f));
  await waitFor(() => expect(f.open.agent.state).toMatchObject({ status: "finished", usage: null }));
  expect(f.open.agent.busy).toBe(false);
  expect(f.open.shown.canUndo).toBe(false);
  expect(f.calls).toHaveLength(1);
});

test("a saved design without confirmed Library access sends nothing", async () => {
  const f = await fixture({ saved: true });
  const send = await compose(f);
  f.library.isDown = true;
  if (!send.form) throw new Error("Missing agent composer");
  fireEvent.submit(send.form);
  await waitFor(() => expect(f.open.agent.state).toMatchObject({ status: "refused", code: "design_access" }));
  expect(f.open.agent.busy).toBe(false);
  expect(f.calls).toHaveLength(0);
});

test("a saved design refuses a proposal if its existing Library lock is lost before applying", async () => {
  const stream = streaming();
  const f = await fixture({ saved: true, answer: () => stream.response });
  await submit(f, await compose(f));
  f.library.jordanEdits();
  await stream.write(frame(done()));
  await stream.end();
  await waitFor(() => expect(f.open.editing?.readOnly?.holder.by).toBe("jordan"));
  expect(f.open.agent.busy).toBe(false);
  expect(f.open.shown.state.number).toBe(1);
  expect(f.calls).toHaveLength(1);
});

test("a stale displayed design revision cannot initiate a request", async () => {
  const f = await fixture();
  const seen = f.open.shown.state.number;
  await f.open.run({ type: "design.units", units: "in" });
  await waitFor(() => expect(f.open.operationRevision()?.number).toBe(seen + 1));
  await f.open.agent.send(f.runtime, {
    choice: {
      connection: { id: provider.id, label: "Fixture", revision: provider.updated_at },
      model: { id: "fixture-v1", name: "Fixture", unsuitable: undefined },
    },
    step: command.step,
    message: prompt,
    seen,
  });
  expect(f.open.agent.state).toMatchObject({ status: "refused", code: "design_changed" });
  expect(f.calls).toHaveLength(0);
});

test("CAD does not show the Agent control when there is no connected provider", async () => {
  const f = await fixture({ withProvider: false });
  expect(f.ui.queryByRole("button", { name: "Show agent" })).toBeNull();
  expect(f.open.shown.view?.number).toBe(1);
  expect(f.calls).toHaveLength(0);
});
