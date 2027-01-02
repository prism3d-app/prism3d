import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { waitFor } from "@testing-library/dom";
import { useGeneric } from "../../../profiles/__tests__/generic";
import { reviewDraft } from "../../../settings/draft-process";
import { parseToolpath } from "../../../toolpath/parse";
import { collars } from "./print-settings-collars";
import { openPrintModel } from "./print-settings-engine";
import { deposits, expectedDeposits } from "./print-settings-paths";

// A second footprint, different from the Playwright block in both placement and size.
function post() {
  const corners = [0, 1].flatMap((z) => [`5 8 ${z}`, `11 8 ${z}`, `11 12 ${z}`, `5 12 ${z}`]);
  const facets = ["0321", "4567", "0154", "1265", "2376", "3047"].flatMap((face) => {
    const triangle = (indices: readonly number[]) => {
      const points = indices.map((i) => `vertex ${corners[Number(face[i])]}`).join("\n");
      return `facet normal 0 0 0\nouter loop\n${points}\nendloop\nendfacet`;
    };
    return [triangle([0, 1, 2]), triangle([0, 2, 3])];
  });
  return new NativeBlob([`solid post\n${facets.join("\n")}\nendsolid post`]);
}

test("only a reviewed, compatible adapter receives an offline edit and produces three wall paths", async () => {
  const host = await openPrintModel("post.stl", post(), { offline: true });
  try {
    const { model, plate } = host;
    useGeneric(model);
    expect(await reviewDraft(model, plate)?.change("global", "walls", 3)).toEqual({ status: "changed" });
    await waitFor(() => expect(host.ready()).toBe("ready"));
    const stamp = model.editStamp;
    expect(await host.compare("petg")).toEqual({ status: "refused", reason: "incompatible" });
    expect(model.editStamp).toBe(stamp);
    expect(model.plans.draft(plate)?.global).toEqual({ walls: 3 });
    const proposal = await host.compare("pla");
    if (proposal.status !== "ready") throw new Error(proposal.reason);
    expect(model.plans.read(plate)?.selection).toBeNull();
    expect(proposal.review.translated.global).toEqual({ walls: 3 });
    expect(await proposal.accept()).toEqual({ status: "changed" });
    const { bytes, reviewed, result } = await host.slice();
    expect(result.recipe).toEqual(reviewed);
    const parsed = parseToolpath(new Uint8Array(bytes));
    if (parsed.status !== "toolpath") throw new Error(parsed.status);
    expect(parsed.path.lines[1]?.ends).toEqual(new Uint32Array([8]));
    expect(model.plans.draft(plate)?.global).toEqual({ walls: 3 });
  } finally {
    host.close();
  }
});

test("the isolated SDK worker offsets the post's walls from its edges by the resolved widths", async () => {
  const host = await openPrintModel("post.stl", post());
  try {
    await waitFor(() => expect(host.ready()).toBe("ready"));
    const { reviewed, result, bytes } = await host.slice();
    expect(result.recipe).toEqual(reviewed);
    const parsed = parseToolpath(new Uint8Array(bytes));
    if (parsed.status !== "toolpath") throw new Error(parsed.status);
    expect(parsed.path.heights).toEqual(new Float64Array([0.2]));
    expect(parsed.path.lines.map(({ purpose, ends }) => [purpose, ...ends])).toEqual([
      ["outer", 4],
      ["inner", 4],
    ]);
    expect(parsed.path.lines[0]?.points.slice(0, 6)).toEqual(new Float32Array([5.2, 8.2, 0.2, 10.8, 8.2, 0.2]));
    expect(parsed.path.lines[1]?.points.slice(-6)).toEqual(new Float32Array([5.6, 11.4, 0.2, 5.6, 8.6, 0.2]));
    const change = { plate: host.plate, target: host.entry, scope: "global" } as const;
    host.model.plans.stageProcess({ ...change, key: "walls", value: 3 })?.();
    host.model.plans.stageProcess({ ...change, key: "outer_wall_line_width", value: 0.6 })?.();
    expect(host.state()).toEqual({ status: "idle" });
    const changed = await host.slice();
    expect(changed.result.recipe.settingsSha256).not.toBe(reviewed.settingsSha256);
    const wider = parseToolpath(new Uint8Array(changed.bytes));
    if (wider.status !== "toolpath") throw new Error(wider.status);
    expect(wider.path.lines[0]?.points.slice(0, 6)).toEqual(new Float32Array([5.3, 8.3, 0.2, 10.7, 8.3, 0.2]));
    expect(wider.path.lines[1]?.ends).toEqual(new Uint32Array([8]));
    expect(wider.path.lines[1]?.points.slice(-6)).toEqual(new Float32Array([6.2, 10.8, 0.2, 6.2, 9.2, 0.2]));
  } finally {
    host.close();
  }
});

test("a shared mesh keeps distinct wall paths and only the selected occurrence's exception on reopen", async () => {
  const file = await collars();
  const host = await openPrintModel("collars.3mf", new NativeBlob([await file.arrayBuffer()]));
  try {
    await waitFor(() => expect(host.ready()).toBe("ready"));
    const { model, plate, entry } = host;
    expect((await model.items(plate, 0))?.map(({ name }) => name)).toEqual(["Collar 1", "Collar 2"]);
    expect(deposits(new Uint8Array((await host.slice()).bytes))).toEqual(expectedDeposits([2, 2]));
    const global = model.plans.stageProcess({ target: entry, plate, scope: "global", key: "walls", value: 3 });
    expect(global?.()).toBe(true);
    const overrides = model.plans.read(plate)?.overrides;
    if (!overrides) throw new Error("Missing plate overrides");
    // Reverse the Playwright case: local follows the occurrence ID, never the first mesh.
    const changed = { ...overrides, process: { walls: 5 }, local: { i1: { walls: 4 } } };
    expect(model.plans.configure(plate, entry.selection, changed)).toBe(true);
    expect(host.state()).toEqual({ status: "idle" });
    const slice = await host.slice(["i0", "i1"]);
    expect(slice.local).toMatchObject([
      { source: "plate", value: { value: 5 } },
      { source: "object", value: { value: 4 } },
    ]);
    expect(deposits(new Uint8Array(slice.bytes))).toEqual(expectedDeposits([5, 4]));
    const restored = await openPrintModel("saved.3mf", await host.save(), { restore: true });
    try {
      await waitFor(() => expect(restored.ready()).toBe("ready"));
      expect(restored.model.plans.read(restored.plate)?.overrides).toEqual(changed);
      expect(restored.model.plans.process(restored.plate)).toEqual({ global: { walls: 3 }, plate: { walls: 5 } });
      expect(restored.state()).toEqual({ status: "idle" });
      expect(await restored.slice(["i0", "i1"])).toEqual(slice);
    } finally {
      restored.close();
    }
  } finally {
    host.close();
  }
});
