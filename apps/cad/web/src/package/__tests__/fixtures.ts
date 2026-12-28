import { writeArchive } from "@prism3d/shared/archive";
import { digestOf, type Mesh, type Result } from "@prism3d/shared/cad/result";
import { plate } from "../../design/__tests__/fixtures";
import type { Design } from "../../design/design";
import { writeDesign } from "../../design/document";
import { type PackageContent, writePackage } from "../package";

export const encode = (text: string) => new TextEncoder().encode(text);
export const digestOfDesign = (design: Design) => digestOf(encode(writeDesign(design)));

/** The smallest closed surface. */
export const pyramid: Mesh = {
  points: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]),
  triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
};

export const result: Result = {
  design: digestOfDesign(plate),
  bodies: [
    { id: "s_block/1", mesh: pyramid },
    { id: "s_block/2", mesh: pyramid },
  ],
};

export const font = encode("not really a font");
export const content = { design: plate, result, files: new Map([[digestOf(font), font]]) } satisfies PackageContent;

export async function saved(given: PackageContent = content) {
  const file = await writePackage(given);
  if (!file) throw new Error("The package was too large to write");
  return file;
}

/** A package with any files in it, as someone else could have made it. */
export const forged = (files: Readonly<Record<string, string | Uint8Array>>) =>
  writeArchive(
    new Map(Object.entries(files).map(([path, bytes]) => [path, typeof bytes === "string" ? encode(bytes) : bytes])),
  );

const signature = { file: [0x50, 0x4b, 3, 4], listing: [0x50, 0x4b, 1, 2] };

/** The same ZIP after changing the bytes of one header of the first file whose path matches. */
export async function tampered(file: Blob, part: keyof typeof signature, path: string, change: (at: DataView) => void) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const start = part === "file" ? 30 : 46;
  const found = bytes.findIndex(
    (_, at) =>
      signature[part].every((byte, offset) => bytes[at + offset] === byte) &&
      encode(path).every((byte, offset) => bytes[at + start + offset] === byte),
  );
  if (found < 0) throw new Error(`No ${part} header for ${path}`);
  change(new DataView(bytes.buffer, found));
  return new Blob([bytes]);
}
