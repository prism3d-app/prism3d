/**
 * The smallest program that uses what the engine is built with: SIMD, exceptions and tail calls. Browsers got tail
 * calls last: Chrome in 112, Firefox in 121 and Safari in 17.2.
 */
const probe = new Uint8Array([
  ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
  // One type, `() -> ()`, with one function and one exception of it.
  ...[0x01, 0x04, 0x01, 0x60, 0x00, 0x00],
  ...[0x03, 0x02, 0x01, 0x00],
  ...[0x0d, 0x03, 0x01, 0x00, 0x00],
  ...[0x0a, 0x1d, 0x01, 0x1b, 0x00],
  // v128.const 0, drop
  ...[0xfd, 0x0c, ...Array.from({ length: 16 }, () => 0), 0x1a],
  // try, catch_all, end
  ...[0x06, 0x40, 0x19, 0x0b],
  // return_call 0, end
  ...[0x12, 0x00, 0x0b],
]);

/** Asked before anything is loaded. A browser can also have WebAssembly turned off. */
export function canRunCad(assembly: Pick<typeof WebAssembly, "validate"> | undefined = globalThis.WebAssembly) {
  return assembly?.validate(probe) ?? false;
}
