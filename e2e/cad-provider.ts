import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { joinWorkshop, suspendUser } from "./owner-passkey";
import { required } from "./required";

const providers = "/api/ai/providers";
const turn = "/api/ai/cad/turn";
const model = "cad-fixture-model";
const key = "personal-cad-fixture-only";
const fixtureHost = "127.0.0.1:9090";
const text = { type: "text", text: "Fixture: 6 mm" };
const done = { type: "done", call: null, usage: null };

interface Provider {
  readonly id: string;
  readonly updated_at: string;
  readonly shared: boolean;
  readonly has_key: boolean;
}

function fixtureUrl(path: string) {
  const port = process.env["PROJECTS_E2E_MOCKS_PORT"] ?? process.env["PRISM3D_E2E_MOCKS_PORT"];
  if (!port || !/^\d+$/.test(port) || !/^prism3d-e2e-/.test(process.env["COMPOSE_PROJECT_NAME"] ?? "")) {
    throw new Error("Run this test in the disposable Workshop sandbox");
  }
  return `http://127.0.0.1:${port}/fixtures/cad/${path}`;
}

async function connectPersonal(page: Page) {
  const response = await page.request.post(providers, {
    data: {
      kind: "openai_compatible",
      address: `http://${fixtureHost}/fixtures/cad/personal/v1`,
      confirmed_host: fixtureHost,
      key,
    },
  });
  expect(response.status()).toBe(201);
  const body = await response.text();
  expect(body).not.toContain(key); // allow-text-assert: the provider key must never appear in HTTP metadata
  const provider: Provider = JSON.parse(body);
  expect(provider).toMatchObject({
    id: expect.any(String),
    updated_at: expect.any(String),
    shared: false,
    has_key: true,
  });
  return provider;
}

async function connectSharedInSettings(page: Page) {
  const card = page.getByRole("region", { name: "AI providers", exact: true });
  await card.getByRole("button", { name: "Add a provider" }).click();
  await card.getByRole("button", { name: /^OpenAI-compatible/ }).click();
  await card
    .getByRole("textbox", { name: "Address", exact: true })
    .fill(`http://${fixtureHost}/fixtures/cad/shared/v1`);
  await card.getByRole("button", { name: "Connect", exact: true }).click();
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === providers &&
      response.request().method() === "POST" &&
      response.status() === 201,
  );
  await card.getByRole("button", { name: "Confirm host & connect", exact: true }).click();
  const provider: Provider = await (await saved).json();
  expect(provider).toMatchObject({ shared: true, has_key: false });
  await card.getByRole("button", { name: "Done", exact: true }).click();
  await expect(card.getByRole("list", { name: "Connected providers" }).getByRole("button")).toHaveAttribute(
    "data-saved",
    "shared",
  );
  return provider;
}

function requestFor(provider: Provider, prompt = "Measure the hole") {
  return {
    provider: provider.id,
    revision: provider.updated_at,
    model,
    messages: [{ role: "user", text: prompt, images: [] }],
  };
}

function events(body: string) {
  return body.split(/\r?\n/).flatMap((line) => (line.startsWith("data:") ? [JSON.parse(line.slice(5))] : []));
}

async function readTurn(page: Page, provider: Provider, prompt?: string) {
  const response = await page.request.post(turn, { data: requestFor(provider, prompt) });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("text/event-stream");
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  const body = await response.text();
  return events(body);
}

async function heldInBrowser(page: Page, provider: Provider) {
  await page.evaluate(
    ({ turn, data }) => {
      const controller = new AbortController();
      delete document.documentElement.dataset["cadFixtureText"];
      const request = fetch(turn, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
        signal: controller.signal,
      })
        .then(async (response) => {
          const reader = response.body?.getReader();
          if (!reader) return { status: response.status, body: "" };
          const decoder = new TextDecoder();
          let body = "";
          for (let next = await reader.read(); !next.done; next = await reader.read()) {
            body += decoder.decode(next.value, { stream: true });
            document.documentElement.dataset["cadFixtureText"] = body;
          }
          return { status: response.status, body: body + decoder.decode() };
        })
        .catch((error: unknown) => ({ status: controller.signal.aborted ? "aborted" : String(error), body: "" }));
      Object.assign(window, { __cadFixture: { controller, request } });
    },
    { turn, data: requestFor(provider, "fixture:hold") },
  );
  await expect
    .poll(async () => {
      const body = await page.locator("html").getAttribute("data-cad-fixture-text");
      return body?.endsWith("\n\n") ? events(body) : [];
    })
    .toEqual([text]);
}

interface Held {
  readonly controller: AbortController;
  readonly request: Promise<{ readonly status: string | number; readonly body: string }>;
}

const heldKey = "__cadFixture";
const finish = (page: Page) => page.evaluate((key) => (Reflect.get(window, key) as Held).request, heldKey);
const cancel = (page: Page) => page.evaluate((key) => (Reflect.get(window, key) as Held).controller.abort(), heldKey);

async function fixtureState(request: APIRequestContext) {
  const response = await request.get(fixtureUrl("requests"));
  expect(response.ok()).toBe(true);
  return response.json();
}

async function release(request: APIRequestContext) {
  const response = await request.post(fixtureUrl("release"));
  expect(response.status()).toBe(204);
}

export async function verifyCadProviders(page: Page, browser: Browser, baseURL: string | undefined) {
  fixtureUrl("requests");
  await page.goto("/settings");
  await expect(page.getByRole("region", { name: "AI providers" })).toBeVisible();
  const shared = await connectSharedInSettings(page);
  const personal = await connectPersonal(page);
  const context = await browser.newContext({
    baseURL: required(baseURL, "disposable Host URL"),
    storageState: { cookies: [], origins: [] },
  });
  try {
    const visitor = await context.newPage();
    const member = await joinWorkshop(page, visitor, "CAD test maker", "/workspace/cad");
    const visible = await visitor.request.get(providers);
    expect(await visible.json()).toMatchObject({ providers: [{ id: shared.id, shared: true }] });
    const blocked = await visitor.request.post(turn, { data: requestFor(personal), maxRedirects: 0 });
    expect(blocked.status()).toBe(404);
    expect((await fixtureState(page.request)).calls).toEqual([]);
    expect(await readTurn(visitor, shared)).toEqual([text, done]);
    expect(await readTurn(page, personal, "fixture:rate-limit")).toEqual([{ type: "error", code: "usage_limit" }]);
    expect(await readTurn(page, personal)).toEqual([text, done]);

    await heldInBrowser(page, personal);
    await cancel(page);
    expect(await finish(page)).toEqual({ status: "aborted", body: "" });
    await release(page.request);

    await heldInBrowser(visitor, shared);
    await suspendUser(page, member.profile, member.version);
    await release(page.request);
    expect(events((await finish(visitor)).body)).toEqual([text, { type: "error", code: "access_lost" }]);
    expect((await visitor.request.post(turn, { data: requestFor(shared), maxRedirects: 0 })).status()).toBe(401);
    expect((await fixtureState(page.request)).calls).toEqual([
      { target: "shared", credential: "none", hadCookie: false },
      { target: "personal", credential: "fixture", hadCookie: false },
      { target: "personal", credential: "fixture", hadCookie: false },
      { target: "personal", credential: "fixture", hadCookie: false },
      { target: "shared", credential: "none", hadCookie: false },
    ]);
  } finally {
    await context.close();
    for (const provider of [personal, shared]) {
      expect((await page.request.delete(`${providers}/${provider.id}`)).status()).toBe(204);
    }
  }
}
