import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { OpenModel } from "../../open/open-model";
import { referenceVolume } from "../../physical-target/reference-volume";
import { reviewPlateSettings } from "../../settings/resolve";
import { ServerSlice } from "../slice";
import type { Profile } from "../wire";

const offer: Profile = {
  server: "orca_slicer",
  version: "fixture+one",
  preview: null,
  target: { maker: "other", model: "Example", nozzle_microns: 400 },
  settings: {
    slicer: "orca_slicer",
    profiles: { printer: "Example", process: "Standard", filaments: ["PLA"], overrides: {} },
  },
};

const attempt = "28b3e739-0500-4c58-adb5-79e6a128a469";
const jobsPath = "/workshop/api/slicer/jobs";

function posted(init: RequestInit): { readonly id: string; readonly plate: string } {
  const plan = init.body instanceof FormData ? init.body.get("plan") : null;
  if (typeof plan !== "string") throw new Error("The browser didn't post a plate");
  const value = JSON.parse(plan);
  return { id: String(value.request.id), plate: String(value.plates[0].id) };
}

function status({ id, plate }: ReturnType<typeof posted>, state: unknown) {
  return Response.json({
    request: { id },
    attempt,
    server: offer.server,
    version: offer.version,
    plates: [{ id: plate, state }],
  });
}

function fixture(
  request: FetchApi,
  preparePlate: ConstructorParameters<typeof ServerSlice>[1]["preparePlate"] = async () => ({
    status: "ready",
    file: new Blob(["plate"]),
    encoding: "stl",
  }),
  offers = [offer],
) {
  const runtime = new BrowserRuntime({
    ingressPath: "/workshop",
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch: (url, init) =>
      url === "/workshop/api/slicer/profiles" ? Promise.resolve(Response.json(offers)) : request(url, init),
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 0, printer_ids: null } });
  const slice = new ServerSlice(runtime, {
    library: undefined,
    preparePlate,
    plates: [
      { id: "plate1", number: 1, sourceNumber: 1, name: null, items: 1, locked: false },
      { id: "plate2", number: 7, sourceNumber: 7, name: null, items: 1, locked: false },
      { id: "plate3", number: 8, sourceNumber: null, name: null, items: 0, locked: false },
    ],
  });
  slice.selectPlate("plate1");
  slice.attach(() => undefined);
  return { runtime, slice };
}

test("review refuses a custom outer width; only a confirmed fixed profile sends the prepared plate", async () => {
  const triangle = new NativeBlob([
    `solid part
    facet normal 0 0 1
    outer loop
    vertex 1 2 0
    vertex 4 2 0
    vertex 1 8 0
    endloop
    endfacet
    endsolid part`,
  ]);
  const model = new OpenModel("part.stl", triangle);
  const uploads: unknown[] = [];
  const { slice } = fixture(async (_, init) => {
    const plan = init.body instanceof FormData ? init.body.get("plan") : null;
    if (typeof plan !== "string") throw new Error("Expected multipart plan");
    uploads.push(JSON.parse(plan).request.settings);
    return status(posted(init), "cancelled");
  }, model.preparePlate);
  // The worker returns a native Blob. Check that boundary with the same constructor.
  const original = globalThis.Blob;
  try {
    Object.assign(globalThis, { Blob: NativeBlob });
    await model.opened;
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    const target = { location: "server", choices: slice.choices, profile: offer } as const;
    const inspect = () => reviewPlateSettings(model, "plate1", target, model.signal);
    const checked = await inspect();
    if (checked.status !== "ready") throw new Error(checked.reason);
    const field = { meaning: "line-width", role: "outer-wall" };
    const proposed = { mode: "explicit", value: 0.42, unit: "mm" } as const;
    for (const site of [{ scope: "process" }, { scope: "local", id: "i0" }] as const) {
      expect(checked.resolve({ field, proposed, site })).toEqual({
        status: "refused",
        reason: "unsupported",
        field,
        site,
      });
    }
    slice.confirm("plate1");
    expect(uploads).toEqual([]);
    await slice.start("plate1");
    expect(uploads).toEqual([offer.settings]);
    slice.choices.replace([{ ...offer, version: "other" }]);
    expect(checked.resolve({ field, site: { scope: "process" } })).toMatchObject({ reason: "stale" });
    expect(await inspect()).toMatchObject({ reason: "selection" });
    slice.choices.reset();
    expect(await inspect()).toMatchObject({ reason: "unavailable" });
    slice.choices.replace([offer]);
    model.plans.select("plate1", { key: "other", distributionId: "one", slots: 1 });
    expect(await inspect()).toMatchObject({ reason: "unsupported" });
    slice.confirm("plate1");
    await slice.start("plate1");
    expect(slice.screen).toMatchObject({ status: "failed", code: "unsupported" });
    expect(uploads).toEqual([offer.settings]);
  } finally {
    Object.assign(globalThis, { Blob: original });
    model.close();
    slice.detach();
  }
});

test("outside-volume admission refuses a direct start for one plate before any upload", async () => {
  const stock: Profile = { ...offer, target: { ...offer.target, model: "Snapmaker U1" } };
  const uploads: string[] = [];
  const { slice } = fixture(
    async (_, init) => {
      const address = posted(init);
      uploads.push(address.plate);
      return status(address, "cancelled");
    },
    async (plate, _signal, volume) => {
      if (plate === "plate1" && volume === referenceVolume) return { status: "outside-volume" };
      return { status: "ready", encoding: "stl", file: new Blob(["prepared"]) };
    },
    [stock, offer],
  );
  try {
    await waitFor(() => expect(slice.choices.entries).toHaveLength(2));
    slice.choose(0);
    slice.confirm("plate1");
    await slice.start("plate1");
    expect(slice.screen).toMatchObject({ status: "failed", code: "outside-volume" });
    expect(uploads).toEqual([]);

    slice.selectPlate("plate2");
    slice.confirm("plate2");
    await slice.start("plate2");
    expect(uploads).toHaveLength(1);
    slice.selectPlate("plate1");
    slice.choose(1);
    expect(slice.screen).toEqual({ status: "idle" });
  } finally {
    slice.detach();
  }
});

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
    slice.selectPlate("plate3");
    slice.confirm("plate3");
    expect(slice.screen).toEqual({ status: "idle" });
    slice.selectPlate("plate2");
    slice.confirm("plate2");
    expect(slice.screen).toMatchObject({ status: "confirm", editorPlate: "plate2", number: 7 });
    await slice.start("plate2");
    expect(slice.screen).toEqual({ status: "failed", editorPlate: "plate2", code: "unsupported" });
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
    slice.confirm("plate1");
    const start = slice.start("plate1");
    runtime.setSession(null);
    preparation.resolve({ status: "ready", file: new Blob(["plate"]), encoding: "stl" });
    await start;
    expect(slice.screen.status).toBe("idle");
    expect(methods).toEqual([]);
  } finally {
    slice.detach();
  }
});

test("a qualification refresh while preparing cannot submit the old profile", async () => {
  const preparation =
    Promise.withResolvers<Awaited<ReturnType<ConstructorParameters<typeof ServerSlice>[1]["preparePlate"]>>>();
  const writes: string[] = [];
  const { slice } = fixture(
    async (url) => {
      writes.push(url);
      return new Response(null, { status: 500 });
    },
    () => preparation.promise,
  );
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    const start = slice.start("plate1");
    slice.choices.replace([{ ...offer, version: "fixture+new" }]);
    preparation.resolve({ status: "ready", file: new Blob(["prepared"]), encoding: "stl" });
    await start;
    expect(slice.screen).toMatchObject({ status: "failed", code: "profile_changed" });
    expect(writes).toEqual([]);
  } finally {
    slice.detach();
  }
});

test.each(["cancelled", "missing"] as const)("a lost response checks the exact job when it is %s", async (outcome) => {
  let submitted: ReturnType<typeof posted> | undefined;
  const requests: string[] = [];
  const { slice } = fixture(async (url, init) => {
    requests.push(url);
    if (init.method === "POST" && init.body instanceof FormData) {
      submitted = posted(init);
      throw new Error("Connection dropped");
    }
    if (!submitted) throw new Error("Never submitted an ID");
    if (outcome === "missing") return Response.json({ code: "not_found" }, { status: 404 });
    return status(submitted, "cancelled");
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    const expected =
      outcome === "missing" ? { status: "failed", code: "not_found" } : { job: { state: { status: "cancelled" } } };
    await waitFor(() => expect(slice.screen).toMatchObject(expected));
    expect(requests).toEqual(["/workshop/api/slicer/jobs", `/workshop/api/slicer/jobs/${submitted?.id}`]);
  } finally {
    slice.detach();
  }
});

test("the cancellation names the observed attempt and never submits another plate", async () => {
  const poll = Promise.withResolvers<Response>();
  let job: ReturnType<typeof posted> | undefined;
  const { slice } = fixture(async (url, init) => {
    if (url === jobsPath) {
      job = posted(init);
      return status(job, { running: 55 });
    }
    if (!job) throw new Error("No submitted job");
    expect(url).toBe(`${jobsPath}/${job.id}`);
    if (init.method !== "POST") return poll.promise;
    if (typeof init.body !== "string") throw new Error("The cancellation needs the observed attempt");
    expect(JSON.parse(init.body)).toEqual({ attempt, change: "cancel" });
    return status(job, "cancelled");
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    expect(slice.screen).toMatchObject({ job: { state: { status: "running", progress: 55 } } });
    await slice.cancel();
    expect(slice.screen).toMatchObject({ job: { state: { status: "cancelled" } } });
    expect(slice.busy).toBe(false);
  } finally {
    slice.detach();
    poll.resolve(new Response(null, { status: 500 }));
  }
});

test("an unexpected engine is not accepted as the result of an explicit choice", async () => {
  const { slice } = fixture(async (_, init) => {
    const { id, plate } = posted(init);
    return Response.json({
      request: { id },
      attempt,
      server: "bambu_studio",
      version: "other+build",
      plates: [{ id: plate, state: "waiting" }],
    });
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    expect(slice.screen).toEqual({ status: "failed", editorPlate: "plate1", code: "invalid_reply" });
    expect(slice.selectedResult).toBeUndefined();
  } finally {
    slice.detach();
  }
});

test("an unavailable cancellation leaves the running job and its observation intact", async () => {
  const poll = Promise.withResolvers<Response>();
  let job: ReturnType<typeof posted> | undefined;
  const { slice } = fixture(async (url, init) => {
    if (url === jobsPath) {
      job = posted(init);
      return status(job, { running: 55 });
    }
    if (init.method === "POST") throw new Error("Cancellation response lost");
    return poll.promise;
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    await slice.cancel();
    expect(slice.screen).toMatchObject({ job: { state: { status: "running", progress: 55 } } });
    if (!job) throw new Error("Missing submitted job");
    poll.resolve(status(job, "cancelled"));
    await waitFor(() => expect(slice.screen).toMatchObject({ job: { state: { status: "cancelled" } } }));
  } finally {
    slice.detach();
  }
});

test("a rejected upload reports the server code without opening a status poll", async () => {
  const methods: (string | undefined)[] = [];
  const { slice } = fixture(async (_, init) => {
    methods.push(init.method);
    return Response.json({ code: "no_space" }, { status: 507 });
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    expect(slice.screen).toEqual({ status: "failed", editorPlate: "plate1", code: "no_space" });
    expect(methods).toEqual(["POST"]);
  } finally {
    slice.detach();
  }
});

test("returning to the same browser copy reconnects to the existing job after a status outage", async () => {
  let job: ReturnType<typeof posted> | undefined;
  let first = true;
  const { slice } = fixture(async (url, init) => {
    if (url === jobsPath) {
      job = posted(init);
      return status(job, "waiting");
    }
    if (!job) throw new Error("No submitted job");
    expect(url).toBe(`${jobsPath}/${job.id}`);
    if (!first) return status(job, { running: 80 });
    first = false;
    throw new Error("The server wasn't reachable");
  });
  try {
    await waitFor(() => expect(slice.choices.selected).toEqual(offer));
    slice.confirm("plate1");
    await slice.start("plate1");
    await waitFor(() => expect(slice.screen).toMatchObject({ offline: true }));
    slice.detach();
    slice.attach(() => undefined);
    await waitFor(() => expect(slice.screen).toMatchObject({ job: { state: { status: "running", progress: 80 } } }));
  } finally {
    slice.detach();
  }
});
