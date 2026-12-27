import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import {
  alert,
  cleanup,
  click,
  empty,
  enter,
  get,
  open,
  path,
  post,
  preview,
  put,
  select,
  shared,
  state,
} from "./fixture";

afterEach(cleanup);

async function rename() {
  await click("Bench");
  enter("Profile name", "Private edit");
  await click("Review changes");
}

test("loading, unavailable owner, malformed reply and no sampling capability never become an empty policy", async () => {
  const { api } = open();
  const loading = Promise.withResolvers<{ status: number }>();
  api.route(get, () => loading.promise);
  await state("loading");
  loading.resolve({ status: 503 });
  await alert("unavailable");
  expect(screen.queryByRole("button", { name: "New profile" })).toBeNull();
  api.route(get, {
    body: {
      ...empty,
      edit: {
        ...empty.edit,
        profiles: [
          {
            id: "a",
            name: "Test",
            schedule: [{ phase: "idle", purpose: "archive", sampling: { interval_seconds: 0 } }],
          },
        ],
      },
    },
  });
  await click("Try again");
  await alert("unavailable");
  api.route(get, { body: { ...empty, phases: [] } });
  await click("Try again");
  await state("unavailable");
  api.route(get, { body: { ...empty, phases: ["idle"], purposes: ["history"], presets: [] } });
  await select("Try again", "Workshop defaults");
  expect(screen.queryByRole("button", { name: "Printing" })).toBeNull();
  await click("Idle");
  expect(screen.queryByRole("button", { name: "Archive input" })).toBeNull();
  expect(screen.getByRole("button", { name: "Graph history" }).hasAttribute("disabled")).toBe(false);
});

test("a hidden category starts no read and retains an in-progress interval until the session changes", async () => {
  const { api, element, settings, runtime } = open(shared, { visible: false });
  await element.updateComplete;
  expect(api.sent("GET", path)).toEqual([]);
  element.settings = { ...settings, visible: true };
  await select("Bench", "Idle", "Archive input", "Interval");
  enter("Interval (seconds)", "15");
  element.settings = settings;
  await element.updateComplete;
  element.settings = { ...settings, visible: true };
  await element.updateComplete;
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("15");
  const replacement = { ...settings.session, epoch: 2 };
  api.route(get, { body: empty });
  runtime.setSession(replacement);
  element.settings = { ...settings, session: replacement, visible: true };
  await state("empty");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
});

test.each(["capability", "session", "disconnect"])(
  "%s change cancels a preview and a late reply cannot repopulate the next visit",
  async (loss) => {
    const { element, settings, runtime, api, saves } = open(shared);
    const pending = Promise.withResolvers<{ body: typeof preview }>();
    const started = Promise.withResolvers<AbortSignal>();
    api.route(post, (_, init) => {
      if (init?.signal) started.resolve(init.signal);
      return pending.promise;
    });
    await rename();
    await state("previewing");
    fireEvent.keyDown(screen.getByRole("status"), { key: "Escape" });
    await element.updateComplete;
    await state("previewing");
    const signal = await started.promise;
    api.route(get, { body: empty });
    if (loss === "capability") element.settings = { ...settings, capture: false };
    if (loss === "session") runtime.setSession(null);
    if (loss === "disconnect") element.remove();
    await waitFor(() => expect(signal.aborted).toBe(true));
    runtime.setSession(settings.session);
    element.settings = { ...settings };
    if (!element.isConnected) document.body.append(element);
    await state("empty");
    pending.resolve({ body: preview });
    await pending.promise;
    await element.updateComplete;
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
    expect(saves()).toEqual([]);
  },
);

test("a rejected preview or invalid save keeps the draft but drops the authorization to apply", async () => {
  const { api, previews, saves } = open(shared);
  api.route(post, { status: 503 });
  await rename();
  await alert("failed");
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Private edit");
  api.route(post, { body: { ...preview, impacts: [{ changes: [{ rules: [{}] }] }] } });
  await click("Review changes");
  await alert("failed");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  api.route(post, { body: preview });
  api.route(put, { status: 422 });
  await select("Review changes", "Apply change");
  await alert("invalid");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  enter("Profile name", "Updated");
  await click("Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews().at(-1)).toMatchObject({ profiles: [{ name: "Updated" }, { name: "Other" }] });
  expect(saves()).toEqual([previews()[2]]);
});

test.each(["preview", "revision", "save"])(
  "a %s conflict throws out the stale edit and needs a new review after reload",
  async (stage) => {
    const { api, previews, saves } = open(shared);
    if (stage === "preview") api.route(post, { status: 409 });
    if (stage === "revision") api.route(post, { body: { ...preview, revision: "v2" } });
    if (stage === "save") api.route(put, { status: 409 });
    await rename();
    if (stage === "save") await click("Apply change");
    await alert("conflict");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
    api.route(get, { body: { ...shared, edit: { ...shared.edit, revision: "v2" } } });
    api.route(post, { body: { ...preview, revision: "v2" } });
    api.route(put, { body: { revision: "v3" } });
    await select("Reload", "Bench");
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Bench");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review changes" }).disabled).toBe(true);
    enter("Profile name", "New edit");
    await select("Review changes", "Apply change");
    await state("saved");
    expect(previews().at(-1)).toMatchObject({ revision: "v2", profiles: [{ name: "New edit" }, { name: "Other" }] });
    expect(saves()).toEqual(stage === "save" ? previews() : [previews()[1]]);
  },
);

test("an interrupted save does not replay or offer a second apply, even on Escape", async () => {
  const { api, saves } = open(shared);
  const pending = Promise.withResolvers<never>();
  api.route(put, () => pending.promise);
  await rename();
  await click("Apply change");
  await state("saving");
  fireEvent.keyDown(screen.getByRole("status"), { key: "Escape" });
  pending.reject(new Error("Lost reply"));
  await alert("unconfirmed");
  fireEvent.keyDown(screen.getByRole("alert"), { key: "Escape" });
  await alert("unconfirmed");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  api.route(get, { body: empty });
  await click("Reload");
  await state("empty");
  expect(saves()).toHaveLength(1);
});

test.each([get, post, put])("a refusal at %s clears all protected content and offers a safe return", async (route) => {
  let returned = "";
  const { api } = open(shared, {
    navigate: (url) => {
      returned = url;
    },
  });
  api.route(route, { status: route === get ? 401 : 403 });
  if (route !== get) await rename();
  if (route === put) await click("Apply change");
  await alert("denied");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
  await click("Back to Settings");
  expect(returned).toBe("/settings");
});

test("ingress binds every request to the current profile and a denial on a 503 never offers local sign-in", async () => {
  const prefix = "/api/hassio_ingress/test";
  const { api } = open(shared, { ingressPath: prefix, standaloneFilament: true });
  api.route(`PUT ${prefix}${path}`, { status: 503, headers: { "X-Filament-Access": "denied" } });
  await rename();
  await click("Apply change");
  await alert("denied");
  for (const [method, url] of [
    ["GET", path],
    ["POST", `${path}/preview`],
    ["PUT", path],
  ] as const) {
    expect(api.sent(method, `${prefix}${url}`)[0]?.headers.get("x-filament-if-profile")).toBe("admin");
  }
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(1);
});
