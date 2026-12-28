import type { readStep } from "./step";

type Imported = Extract<Awaited<ReturnType<typeof readStep>>, { status: "ready" }>;
type Notice = Imported["model"]["warnings"][number];
type Problem = Exclude<Notice, { kind: "step" }>["kind"];

/** Group before paging, so a repeated part is listed only once even in a large assembly. */
export function stepNotices(notices: readonly Notice[]) {
  const shapes = new Map<string | number, number>();
  const gaps = new Map<string | number, number>();
  const surfaces = new Map<string | null, number>();
  let lines = false;
  for (const notice of notices) {
    const { name } = notice;
    if (notice.kind === "step") {
      if (notice.geometry === "surface") surfaces.set(name, (surfaces.get(name) ?? 0) + notice.count);
      else lines = true;
      continue;
    }
    // Unnamed solids have no shared identity. Keep their numbers separate from numeric names.
    const key = name ?? notice.number;
    const parts = notice.kind === "step-shape" ? shapes : gaps;
    parts.set(key, (parts.get(key) ?? 0) + 1);
  }
  return [
    ...byPart("step-shape", shapes),
    ...byPart("step-gaps", gaps),
    ...Array.from(surfaces, ([name, count]) => ({ kind: "step", geometry: "surface", name, count }) as const),
    ...(lines ? [{ kind: "step-lines" } as const] : []),
  ];
}

function byPart(kind: Problem, parts: ReadonlyMap<string | number, number>) {
  return Array.from(parts, ([key, count]) =>
    typeof key === "number" ? { kind, name: null, number: key, count } : { kind, name: key, count },
  );
}
