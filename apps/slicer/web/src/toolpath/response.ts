import { TOOLPATH_BYTES } from "./format";

/** Bound decoded response bytes, not just a header (which may be absent or describe compressed data). */
export async function readToolpathOriginal(response: Response): Promise<Blob | "toolpath-large"> {
  const stream = response.body;
  if (!stream) return new Blob();
  if (Number(response.headers.get("content-length")) > TOOLPATH_BYTES) {
    void stream.cancel().catch(() => undefined);
    return "toolpath-large";
  }
  const reader = stream.getReader();
  let bytes = new Uint8Array(0);
  let used = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return new Blob([bytes.subarray(0, used)]);
      const size = used + next.value.byteLength;
      if (size > TOOLPATH_BYTES) {
        void reader.cancel().catch(() => undefined);
        return "toolpath-large";
      }
      if (size > bytes.length) {
        const grown = new Uint8Array(Math.min(TOOLPATH_BYTES, Math.max(size, bytes.length * 2)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(next.value, used);
      used = size;
    }
  } finally {
    reader.releaseLock();
  }
}
