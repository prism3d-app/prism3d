import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN } from "../../design/design";
import { engine } from "../../engine/__tests__/model";
import { OcctEngine } from "../../engine/occt";
import type { FromWorker } from "../worker-side";

// The build turns this import into the address of the engine's file.
mock.module("occt-wasm/dist/occt-wasm.wasm?url&no-inline", () => ({ default: "http://localhost/engine.wasm" }));
await import("../design.worker");

const open = () => self.dispatchEvent(new MessageEvent("message", { data: { type: "open", design: EMPTY_DESIGN } }));

function listen() {
  const heard: FromWorker[] = [];
  spyOn(self, "postMessage").mockImplementation((message: FromWorker) => void heard.push(message));
  return heard;
}

afterEach(() => mock.restore());

test("the worker starts the engine from its own file and tells the page what to show", async () => {
  const heard = listen();
  if (!(engine instanceof OcctEngine)) throw new Error("Expected the real engine");
  const start = spyOn(OcctEngine, "start").mockResolvedValue(engine);
  open();
  await waitFor(() => expect(heard.at(-1)).toMatchObject({ shown: { isBuilding: false, view: { bodies: [] } } }));
  expect(start).toHaveBeenCalledWith(new URL("http://localhost/engine.wasm"));
});

test("an engine that cannot start is logged, and the page is told", async () => {
  const heard = listen();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  const fault = new Error("Offline");
  spyOn(OcctEngine, "start").mockRejectedValue(fault);
  open();
  await waitFor(() => expect(heard.at(-1)).toMatchObject({ shown: { stopped: "fault" } }));
  expect(log).toHaveBeenCalledWith(fault);
});
