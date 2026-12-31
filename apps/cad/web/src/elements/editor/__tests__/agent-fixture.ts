import { afterEach, expect } from "bun:test";
import type { FetchApi, Session } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN, type Step } from "../../../design/design";
import { FakeLibrary, revision } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { Editing } from "../../../open/editing";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const opened: OpenDesign[] = [];
afterEach(() => {
  for (const design of opened.splice(0)) design.close();
});

export const profile = { kind: "step", step: "s_base" };
const sketch: Step = {
  id: profile.step,
  type: "sketch",
  version: 2,
  name: "Not shared sketch name",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "20 mm", height: "10 mm" },
};
const extrude: Step = {
  id: "s_solid",
  type: "extrude",
  version: 1,
  name: "Block",
  enabled: true,
  madeBy: "person",
  input: { profile, distance: "4 mm" },
};
export const source: Design = { ...EMPTY_DESIGN, steps: [sketch, extrude] };
export const command = { type: "step.change", step: extrude.id, input: { profile, distance: "7 mm" } };

export const provider = {
  id: "a61c6143-5cef-4691-b9b4-a5807e7fad07",
  updated_at: "2026-12-30T00:00:00.123456Z",
  kind: "openai_compatible",
  shared: true,
  address: "http://fixture.invalid/v1",
  confirmed_host: "fixture.invalid",
  has_key: false,
};
const model = {
  id: "fixture-v1",
  name: "Fixture Model",
  capabilities: { tools: true, streaming: null, images: false },
};

export const done = (args: unknown = command, name = "cad_command") => ({
  type: "done",
  call: { id: "call_1", name, arguments: args, continuation: "do-not-display" },
  usage: { input_tokens: 19, output_tokens: 7 },
});

export const frame = (update: unknown) => `data: ${JSON.stringify(update)}\r\n\r\n`;

export function streaming() {
  const encoder = new TextEncoder();
  const chunks = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const cancelled = Promise.withResolvers<void>();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.resolve(controller);
      },
      cancel() {
        cancelled.resolve();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
  return {
    response,
    cancelled: cancelled.promise,
    async write(part: string) {
      (await chunks.promise).enqueue(encoder.encode(part));
    },
    async end() {
      (await chunks.promise).close();
    },
  };
}

export const reply = (...updates: readonly unknown[]) =>
  new Response(updates.map(frame).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

const prefix = "/fixture";
const providers = `${prefix}/api/ai/providers`;
const route = `${prefix}/api/ai/cad/turn`;
export const prompt = "Make Block 7 mm deep.";

export async function fixture({
  answer = () => reply(done()),
  design = source,
  saved = false,
  withProvider = true,
  engine = new OtherEngine(),
}: {
  readonly answer?: (init: RequestInit) => Response | Promise<Response>;
  readonly design?: Design;
  readonly saved?: boolean;
  readonly withProvider?: boolean;
  readonly engine?: OtherEngine;
} = {}) {
  const calls: RequestInit[] = [];
  const started = Promise.withResolvers<void>();
  const library = new FakeLibrary();
  const fetch: FetchApi = async (url, init) => {
    if (url === providers) return Response.json({ providers: withProvider ? [provider] : [], keeps_keys: false });
    if (url === `${providers}/${provider.id}/models`) {
      return Response.json({
        models: [model, { ...model, id: "text-only", name: "Text only", capabilities: { tools: false } }],
      });
    }
    if (url === route) {
      calls.push(init);
      started.resolve();
      return answer(init);
    }
    return library.answer(url, init, "maker");
  };
  const runtime = library.runtime("maker", { ingressPath: prefix, fetch });
  const worker = new LocalWorker({ start: async () => engine });
  const open = new OpenDesign(
    "Not shared design name",
    design,
    saved ? { saved: revision, editing: new Editing(runtime) } : {},
    () => worker,
  );
  opened.push(open);
  runtime.openWork.hold(open);
  const editor = Object.assign(new element(), { design: open, runtime });
  document.body.append(editor);
  await waitFor(() => expect(open.operationRevision()?.number).toBe(1));
  if (saved) await waitFor(() => expect(library.holder?.by).toBe("maker"));
  return { calls, started: started.promise, open, worker, editor, runtime, library, ui: within(editor) };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function compose({ ui, editor }: Fixture) {
  fireEvent.click(await ui.findByRole("button", { name: "Show agent" }));
  await editor.updateComplete;
  const choose = (name: string, value: string) =>
    fireEvent.change(ui.getByRole("combobox", { name }), { target: { value } });
  choose("Connection", provider.id);
  const unsuitable = await ui.findByRole<HTMLOptionElement>("option", { name: /Text only/ });
  expect(unsuitable.disabled).toBe(true);
  choose("Model", model.id);
  choose("Extrude step", extrude.id);
  fireEvent.input(ui.getByRole("textbox", { name: "Message agent" }), { target: { value: prompt } });
  await editor.updateComplete;
  return ui.getByRole<HTMLButtonElement>("button", { name: "Send" });
}

export function submit(fixture: Fixture, button: HTMLButtonElement) {
  const form = button.form;
  if (!form || button.disabled) throw new Error("The request is not ready");
  fireEvent.submit(form);
  return fixture.started;
}

export const anotherSession: Session = {
  epoch: 2,
  access: { profile: "maker", role: "user", version: 1, printer_ids: null },
};
