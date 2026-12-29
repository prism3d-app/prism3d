import { expect, test } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { ServerSlice } from "../slice";
import type { Profile } from "../wire";

const offer: Profile = {
  server: "orca_slicer",
  version: "fixture+one",
  target: { maker: "other", model: "Example", nozzle_microns: 400 },
  settings: {
    slicer: "orca_slicer",
    profiles: { printer: "Example", process: "Standard", filaments: ["PLA"], overrides: {} },
  },
};

function fixture(
  request: FetchApi,
  preparePlate: ConstructorParameters<typeof ServerSlice>[1]["preparePlate"] = async () => ({
    status: "ready",
    file: new Blob(["plate"]),
    encoding: "stl",
  }),
) {
  const runtime = new BrowserRuntime({
    ingressPath: "/workshop",
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch: (url, init) =>
      url === "/workshop/api/slicer/profiles" ? Promise.resolve(Response.json([offer])) : request(url, init),
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 0, printer_ids: null } });
  const slice = new ServerSlice(runtime, { library: undefined, preparePlate });
  slice.attach(() => undefined);
  return { runtime, slice };
}

test("if plate preparation refuses, the user sees the refusal without sending the original", async () => {
  const requests: string[] = [];
  const { slice } = fixture(
    async (url) => {
      requests.push(url);
      return new Response(null, { status: 500 });
    },
    async () => ({ status: "unsupported" }),
  );
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm(2);
    await slice.start(2);
    expect(slice.screen).toEqual({ status: "failed", number: 2, code: "unsupported" });
    expect(requests).toEqual([]);
  } finally {
    slice.detach();
  }
});

test("a session change while preparing cannot send the previous session's plate", async () => {
  const preparation =
    Promise.withResolvers<Awaited<ReturnType<ConstructorParameters<typeof ServerSlice>[1]["preparePlate"]>>>();
  const methods: (string | undefined)[] = [];
  const { runtime, slice } = fixture(
    async (_, init) => {
      methods.push(init.method);
      return new Response(null, { status: 500 });
    },
    () => preparation.promise,
  );
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm(1);
    const start = slice.start(1);
    runtime.setSession(null);
    preparation.resolve({ status: "ready", file: new Blob(["plate"]), encoding: "stl" });
    await start;
    expect(slice.screen.status).toBe("idle");
    expect(methods).toEqual([]);
  } finally {
    slice.detach();
  }
});

test("a lost submission response looks up the exact job without uploading again", async () => {
  let submitted: { readonly id: string; readonly plate: string } | undefined;
  const attempt = "28b3e739-0500-4c58-adb5-79e6a128a469";
  const requests: string[] = [];
  const { slice } = fixture(async (url, init) => {
    requests.push(url);
    if (init.method === "POST" && init.body instanceof FormData) {
      const part = init.body.get("plan");
      if (typeof part !== "string") throw new Error("Missing plan");
      const plan = JSON.parse(part);
      submitted = { id: String(plan.request.id), plate: String(plan.plates[0].id) };
      throw new Error("Connection dropped");
    }
    if (!submitted) throw new Error("Never submitted an ID");
    return Response.json({
      request: { id: submitted.id },
      attempt,
      server: offer.server,
      version: offer.version,
      plates: [{ id: submitted.plate, state: "cancelled" }],
    });
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm(1);
    await slice.start(1);
    await waitFor(() => expect(slice.screen).toMatchObject({ job: { state: { status: "cancelled" } } }));
    expect(requests).toEqual(["/workshop/api/slicer/jobs", `/workshop/api/slicer/jobs/${submitted?.id}`]);
  } finally {
    slice.detach();
  }
});
