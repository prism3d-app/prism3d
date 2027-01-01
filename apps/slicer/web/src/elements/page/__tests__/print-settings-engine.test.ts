import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { waitFor } from "@testing-library/dom";
import { parseToolpath } from "../../../toolpath/parse";
import { openPrintModel } from "./print-settings-engine";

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
