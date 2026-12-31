import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { SavedDesign } from "../saved-design";

export const revision: SavedDesign = {
  projectId: "p1",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Sensor case.cad",
};

/** The part of Library that locks one file, and what everyone is called. */
export class FakeLibrary {
  holder: { session: string; by: string } | undefined;
  revisions = ["r1", "r2", "r3"];
  isDown = false;
  /** It cannot say what the project has in it. */
  hasNoFiles = false;
  readonly names: Record<string, string> = { jordan: "Jordan Lee", sam: "Sam" };
  readonly calls: string[] = [];

  jordanEdits(session = "theirs", by = "jordan") {
    this.holder = { session, by };
  }

  /** `me` is who is signed in. */
  answer(url: string, { method = "GET" }: RequestInit, me: string) {
    this.calls.push(`${method} ${url}`);
    if (this.isDown) return Promise.reject(new TypeError("Offline"));
    return Promise.resolve(this.#answer(url, method, me));
  }

  #answer(url: string, method: string, me: string) {
    if (url.endsWith("/api/ai/providers")) return Response.json({ providers: [], keeps_keys: false });
    const name = /people\/(.+)\/name$/.exec(url)?.[1];
    if (name) return this.names[name] ? Response.json({ name: this.names[name] }) : new Response(null, { status: 404 });
    if (url.endsWith("/files")) return this.#files();
    return /\/lock(?:\/[^/]+)?$/.test(url) ? this.#lock(url, method, me) : new Response(null, { status: 404 });
  }

  #files() {
    if (this.hasNoFiles) return new Response(null, { status: 503 });
    const revisions = this.revisions.map((id) => ({ id, file_name: "Sensor case.cad" }));
    return Response.json({ files: [{ id: "f1", revisions }] });
  }

  #lock(url: string, method: string, me: string) {
    if (url.endsWith("/lock")) return Response.json({ holder: this.holder ? { held_by: this.holder.by } : null });
    const session = url.split("/").at(-1) ?? "";
    if (method === "DELETE") {
      if (this.holder?.session === session) this.holder = undefined;
      return new Response(null, { status: 204 });
    }
    this.holder ??= { session, by: me };
    const isOurs = this.holder.session === session && this.holder.by === me;
    return Response.json({ holder: {}, held_by: this.holder.by }, { status: isOurs ? 200 : 409 });
  }

  runtime(profile = "maker", options: Partial<ConstructorParameters<typeof BrowserRuntime>[0]> = {}) {
    const runtime = new BrowserRuntime({
      installed: [
        { id: "host", apiBase: "/api/" },
        ...["cad", "projects"].map((id) => ({ id, apiBase: `/api/${id}/` })),
      ],
      fetch: (url, init) => this.answer(url, init, profile),
      ...options,
    });
    runtime.setSession({
      epoch: 1,
      access: { role: "user", profile, version: 1, printer_ids: null },
      remembered: true,
    });
    return runtime;
  }
}
