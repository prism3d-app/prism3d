interface Request {
  readonly type: "mesh" | "build";
  readonly rings?: number;
}

/** A closed curved shell, with regularly spaced ribs so rotation is visible. */
function shell(rings: number) {
  const sides = 256;
  const points = new Float32Array(rings * sides * 3);
  const triangles = new Uint32Array(rings * sides * 6);
  for (let ring = 0; ring < rings; ring++) {
    const angle = (ring / rings) * 2 * Math.PI;
    const radius = 12 + 1.5 * Math.cos(9 * angle);
    for (let side = 0; side < sides; side++) {
      const sweep = (side / sides) * 2 * Math.PI;
      const at = ring * sides + side;
      const outer = 40 + radius * Math.cos(sweep);
      const nextRing = ((ring + 1) % rings) * sides;
      const nextSide = (side + 1) % sides;
      points.set([outer * Math.cos(angle), outer * Math.sin(angle), radius * Math.sin(sweep)], at * 3);
      triangles.set(
        [at, nextRing + side, nextRing + nextSide, at, nextRing + nextSide, ring * sides + nextSide],
        at * 6,
      );
    }
  }
  return { points, triangles };
}

self.addEventListener("message", ({ data }: MessageEvent<Request>) => {
  if (data.type === "mesh") {
    const { points, triangles } = shell(data.rings ?? 768);
    // Clone, as the CAD worker does when it must keep its own geometry for saving.
    self.postMessage({ points, triangles, sentAt: performance.timeOrigin + performance.now() });
    return;
  }
  // A non-yielding job, like a synchronous kernel call. It never interacts with the renderer.
  self.postMessage("building");
  const until = performance.now() + 2_000;
  while (performance.now() < until) Math.sqrt(Math.random());
  self.postMessage("built");
});
