import { expect, type Page, type Route, test } from "@playwright/test";
import { appPort } from "../selection";
import { userSession } from "../session";
import { currentBrowser, openSettings } from "./fixture";

// Same isolated Vite host, with a domain rather than an IP for WebAuthn's relying party.
const origin = `http://localhost:${appPort("settings")}`;
test.use({ baseURL: origin, serviceWorkers: "block" });

const api = "/api/session/hosted-links";
const requestId = "20000000-0000-4000-8000-000000000002";
const reviewUrl = "https://identity.example/approvals/show/30000000-0000-4000-8000-000000000003?provider=google";
const linkedAccount = { id: "40000000-0000-4000-8000-000000000004", provider: "github" };
const otherAccount = { id: "50000000-0000-4000-8000-000000000005", provider: "google" };
const now = Date.parse("2026-12-21T12:00:00Z");
const profile = {
  id: "fixture",
  name: "Ada",
  workshop_role: "user",
  suspended: false,
  access_version: 1,
  printer_ids: null,
  sign_ins: [],
  passkeys: [{ id: "key", label: currentBrowser.label, created_at: currentBrowser.created_at, last_used_at: null }],
};

test("a personal browser disconnects the selected online account locally, even with the provider unavailable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await userSession(page, profile.id);
  await page.route("/api/people?scope=self", (route) =>
    route.fulfill({ json: { you: profile.id, people: [profile], invites: [] } }),
  );
  const external: string[] = [];
  await page.context().route(
    (url) => url.origin !== origin,
    (route) => {
      external.push(route.request().url());
      return route.abort();
    },
  );
  let links = [linkedAccount, otherAccount];
  await page.route(api, (route) => route.fulfill({ json: { links, fresh_local_proof: true } }));
  const removal = page.waitForResponse(`${api}/${linkedAccount.id}`);
  await page.route(`${api}/${linkedAccount.id}`, (route) => {
    expect(route.request().method()).toBe("DELETE");
    expect(route.request().headers()["x-prism3d-hosted-action"]).toBe("browser");
    expect(route.request().headers()["x-filament-if-profile"]).toBe(profile.id);
    links = [otherAccount];
    return route.fulfill({ json: { ended_browsers: 1 } });
  });
  const unexpected = await openSettings(page);
  await page.getByRole("link", { name: "Manage your sign-in" }).click();
  const button = page.getByRole("button", { name: "Disconnect GitHub" });
  await button.click();
  const confirmation = page.getByRole("alertdialog", { name: "Disconnect GitHub?" });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(button).toBeFocused();
  await button.click();
  await confirmation.getByRole("button", { name: "Disconnect", exact: true }).click();
  expect((await removal).status()).toBe(200);
  await expect(page.locator('[role="status"][data-code="disconnected"]')).toBeVisible();
  await expect(page.getByRole("listitem", { name: "GitHub" })).toHaveCount(0);
  await expect(page.getByRole("listitem", { name: "Google" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Ada's passkeys" })).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);
  expect(external).toEqual([]);
  expect(unexpected).toEqual([]);
});

async function registerPasskey(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  // Generate the credential inside Chromium. Only its public ID leaves the browser.
  return page.evaluate(async () => {
    const key = await navigator.credentials.create({
      publicKey: {
        rp: { name: "Workshop" },
        user: { id: new Uint8Array([1]), name: "fixture", displayName: "Ada" },
        challenge: new Uint8Array(32).fill(1),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { userVerification: "required", residentKey: "discouraged" },
      },
    });
    if (!(key instanceof PublicKeyCredential)) throw new Error("Expected a virtual passkey");
    return key.id;
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function post(route: Route) {
  const request = route.request();
  expect(request.method()).toBe("POST");
  expect(request.headers()["x-prism3d-hosted-action"]).toBe("browser");
  const body: unknown = request.postDataJSON();
  if (!record(body)) throw new Error("Expected a hosted link request");
  return body;
}

function proofOf(body: Record<string, unknown>) {
  const proof = body["tab_proof"];
  if (typeof proof !== "string") throw new Error("Missing tab proof");
  const bytes = Buffer.from(proof, "base64url");
  expect(bytes.length).toBe(32);
  expect(bytes.toString("base64url")).toBe(proof);
  return proof;
}

async function serveReview(page: Page) {
  let approved = false;
  // The initial navigation of a new tab can only be intercepted at context level.
  await page.context().route(
    (url) => url.origin !== origin,
    (route) => route.abort(),
  );
  await page.context().route(reviewUrl, (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      return route.fulfill({
        contentType: "text/html",
        body: `<form method="post"><label>Workshop code <input name="code"></label><button>Approve</button></form>`,
      });
    }
    expect(request.method()).toBe("POST");
    expect(request.postDataJSON()).toEqual({ code: "ABC123" });
    approved = true;
    return route.fulfill({ contentType: "text/html", body: "<p>Approved</p>" });
  });
  return () => approved;
}

async function serveLinks(page: Page, fresh: boolean) {
  await page.clock.install({ time: new Date(now) });
  const approved = await serveReview(page);
  await userSession(page, profile.id);
  await page.route("/api/people?scope=self", (route) =>
    route.fulfill({ json: { you: profile.id, people: [profile], invites: [] } }),
  );
  let linked = false;
  await page.route(api, (route) => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { links: linked ? [linkedAccount] : [], fresh_local_proof: fresh } });
  });
  const unexpected = await openSettings(page);
  const credentialId = fresh ? null : await registerPasskey(page);
  let tabProof = "";
  if (credentialId) {
    await page.route(`${api}/options`, (route) => {
      const body = post(route);
      tabProof = proofOf(body);
      expect(body).toEqual({ provider: "google", tab_proof: tabProof });
      const publicKey = {
        challenge: Buffer.alloc(32, 2).toString("base64url"),
        rpId: "localhost",
        userVerification: "required",
        allowCredentials: [{ type: "public-key", id: credentialId }],
      };
      return route.fulfill({ json: { publicKey, ceremony: "fixture-ceremony" } });
    });
  }
  await page.route(`${api}/start`, (route) => {
    const body = post(route);
    if (fresh) tabProof = proofOf(body);
    expect(body).toEqual({
      provider: "google",
      tab_proof: tabProof,
      ...(credentialId && {
        proof: {
          credential: expect.objectContaining({
            id: credentialId,
            type: "public-key",
            response: expect.objectContaining({
              authenticatorData: expect.any(String),
              clientDataJSON: expect.any(String),
              signature: expect.any(String),
            }),
          }),
          ceremony: "fixture-ceremony",
        },
      }),
    });
    return route.fulfill({
      status: 201,
      json: { id: requestId, review_url: reviewUrl, comparison_code: "ABC123", expires_at: now / 1000 + 300 },
    });
  });
  await page.route(`${api}/poll`, (route) => {
    expect(post(route)).toEqual({ id: requestId, tab_proof: tabProof });
    if (!approved()) return route.fulfill({ status: 202 });
    linked = true;
    return route.fulfill({ json: { linked: linkedAccount.id } });
  });
  return { unexpected, proof: () => tabProof };
}

async function startLink(page: Page, fresh: boolean) {
  const { proof, unexpected } = await serveLinks(page, fresh);
  await page.getByRole("link", { name: "Manage your sign-in" }).click();
  const link = page.getByRole("link", { name: "Link Google", exact: true });
  await expect(link).toHaveAttribute("href", "/settings?view=link-google");
  await link.click();
  await expect(page).toHaveURL("/settings?view=link-google");
  await expect(page.getByRole("heading", { name: "Link Google?", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  if (!fresh) await page.getByRole("button", { name: "Use a passkey" }).click();
  await expect(page.getByText("ABC123", { exact: true })).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);
  const review = page.getByRole("link", { name: "Open review in a new tab" });
  await expect(review).toHaveAttribute("href", reviewUrl);
  await expect(review).toHaveAttribute("target", "_blank");
  await expect(review).toHaveAttribute("rel", "noopener noreferrer");
  return { review, tabProof: proof(), unexpected };
}

for (const { width, fresh } of [
  { width: 1356, fresh: false },
  { width: 390, fresh: true },
]) {
  test(`review in a second tab keeps the proof private and links the verified provider to the same User at ${width}px`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { review, tabProof, unexpected } = await startLink(page, fresh);
    await Promise.all([page.waitForResponse(`${api}/poll`), page.clock.fastForward(10_000)]);
    const success = page.locator('[role="status"][data-code="linked"]');
    await expect(success).toHaveCount(0);
    const exposed = await page.evaluate(() =>
      JSON.stringify([location.href, document.body.textContent, localStorage, sessionStorage, document.cookie]),
    );
    expect(exposed).not.toContain(tabProof);
    const [broker] = await Promise.all([context.waitForEvent("page"), review.click()]);
    await expect(broker).toHaveURL(reviewUrl);
    expect(await broker.evaluate(() => ({ opener: window.opener, referrer: document.referrer }))).toEqual({
      opener: null,
      referrer: "",
    });
    await expect(review).toBeVisible();
    await expect(success).toHaveCount(0);
    await broker.getByRole("textbox", { name: "Workshop code" }).fill("ABC123");
    await Promise.all([broker.waitForResponse(reviewUrl), broker.getByRole("button", { name: "Approve" }).click()]);
    await page.bringToFront();
    await page.clock.fastForward(10_000);
    await expect(success).toBeVisible();
    const accounts = page.getByRole("list", { name: "Linked accounts" });
    await expect(accounts.getByRole("listitem", { name: "GitHub", exact: true })).toBeVisible();
    await expect(accounts.getByRole("listitem")).toHaveCount(1);
    const session = await page.evaluate(async () => {
      const specifier = "@prism3d/shared/runtime";
      const { runtimeFor }: typeof import("../../../shared/web/src/runtime") = await import(specifier);
      return runtimeFor(document).session;
    });
    expect(session).toEqual({
      epoch: 1,
      remembered: true,
      access: { role: "user", profile: profile.id, version: 1, printer_ids: null },
    });
    expect(unexpected).toEqual([]);
  });
}

test("cancelling in Settings withdraws the pending request without opening review or adding an account", async ({
  page,
}) => {
  const { review, tabProof, unexpected } = await startLink(page, true);
  await page.route(`${api}/cancel`, (route) => {
    expect(post(route)).toEqual({ id: requestId, tab_proof: tabProof });
    return route.fulfill({ status: 204 });
  });
  await Promise.all([
    page.waitForResponse(`${api}/cancel`),
    page.getByRole("button", { name: "Cancel request" }).click(),
  ]);
  await expect(page.locator('[role="status"][data-code="cancelled"]')).toBeVisible();
  await expect(review).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Linked accounts" }).getByRole("listitem")).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
  expect(unexpected).toEqual([]);
});
