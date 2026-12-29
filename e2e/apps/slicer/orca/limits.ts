export const MAX_TRIANGLES = 20_000;
export const MAX_OUTPUT_BYTES = 512 * 1024;

export function validMesh(points: unknown): points is Float32Array {
  return (
    points instanceof Float32Array &&
    points.length > 0 &&
    points.length % 9 === 0 &&
    points.length <= MAX_TRIANGLES * 9 &&
    points.every((n) => Math.abs(n) <= 271)
  );
}
