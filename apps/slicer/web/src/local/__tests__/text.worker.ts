import { isRecord } from "@prism3d/shared/cad/shape";

function triangleRequest(data: unknown) {
  if (!isRecord(data) || typeof data["control"] !== "string" || !Array.isArray(data["meshes"]))
    throw new Error("Expected a slice request");
  const request: unknown = JSON.parse(data["control"]);
  const [mesh] = data["meshes"];
  if (!isRecord(request) || request["op"] !== "slice" || !(mesh instanceof ArrayBuffer) || mesh.byteLength !== 36)
    throw new Error("Expected one triangle");
  return { request, vertices: new Float32Array(mesh) };
}

// Synthetic SDK worker: draw one edge of the supplied triangle, never a printable file.
self.addEventListener("message", async ({ data }: MessageEvent<unknown>) => {
  const { request, vertices } = triangleRequest(data);
  const [x, y, z, end] = vertices;
  // Fill the advertised output budget so a valid SDK artifact can exceed the smaller preview limit.
  const size = request["maxOutputBytes"];
  if (typeof size !== "number" || size < 128 || size > 16 * 1024 * 1024 + 1) throw new Error("Invalid fixture size");
  const output = new Uint8Array(size).fill(32);
  new TextEncoder().encodeInto(`G90\nM83\nG0 X${x} Y${y} Z${z}\n;TYPE:Outer wall\nG1 X${end} E1\n`, output);
  const hash = await crypto.subtle.digest("SHA-256", output);
  const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const control = JSON.stringify({
    protocol: 1,
    id: request["id"],
    op: "complete",
    result: { recipe: request["recipe"], output: { bytes: output.byteLength, sha256 } },
    estimates: { grams: null, seconds: null },
  });
  self.postMessage({ control, output: output.buffer }, { transfer: [output.buffer] });
});
