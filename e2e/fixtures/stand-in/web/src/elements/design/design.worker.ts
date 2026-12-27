import type { Command, Snapshot } from "./contract";

let snapshot: Snapshot = { run: crypto.randomUUID(), beats: 0, working: false };

function publish(next: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...next };
  self.postMessage(snapshot);
}

self.addEventListener("message", ({ data }: MessageEvent<Command>) => publish({ working: data === "work" }));
setInterval(() => publish({ beats: snapshot.beats + 1 }), 50);
publish({});
