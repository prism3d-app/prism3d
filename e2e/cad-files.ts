import type { Design } from "../apps/cad/web/src/design/design";
import { writePackage } from "../apps/cad/web/src/package/package";

export async function cadFile(name: string, design: Design) {
  const file = await writePackage({ design });
  if (!file) throw new Error("The design is too large");
  return { name, mimeType: "application/zip", buffer: Buffer.from(await file.arrayBuffer()) };
}
