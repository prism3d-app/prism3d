import { execFileSync } from "node:child_process";
import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";

/**
 * The setup code the server printed when it started with no profile (ADR 0004), read from its
 * log the way whoever runs the deployment would.
 */
export function setupCode(project = process.env["COMPOSE_PROJECT_NAME"] ?? "prism3d-e2e"): string {
  const log = execFileSync("docker", ["logs", `${project}-prism3d-1`], { encoding: "utf8", stdio: "pipe" });
  const codes = [...log.matchAll(/Setup code: ([A-Z0-9-]+)/g)];
  const code = codes.at(-1)?.[1];
  if (!code) throw new Error("The server printed no setup code.");
  return code;
}

/** Never follow an API redirect to a successful login document. */
export async function expectUnauthorized(
  request: APIRequestContext,
  paths: readonly string[],
  headers: Record<string, string> = {},
) {
  for (const path of paths) {
    const response = await request.get(path, { headers, maxRedirects: 0 });
    expect(response.status(), path).toBe(401);
    expect(response.headers()["location"], path).toBeUndefined();
    expect(response.headers()["content-type"]?.split(";")[0], path).not.toBe("text/html");
  }
}

export async function expectLogin(page: Page, path: string) {
  const response = await page.goto(path);
  const source = response?.request().redirectedFrom();
  if (!source) throw new Error(`Expected a redirect to sign-in from ${path}`);
  expect(response?.status(), path).toBe(200);
  const login = new URL(page.url());
  expect(login.origin).toBe(new URL(source.url()).origin);
  expect(login.pathname).toBe("/login");
  expect(login.searchParams.get("next")).toBe(path.split("#")[0]);
  await expect(page.locator("prism3d-frame, #prism3d-release, settings-page")).toHaveCount(0);
  await expect(page.getByRole("navigation", { includeHidden: true })).toHaveCount(0);
}

/** Each page gets its own authenticator. Keep it across navigations, never in shared storage state. */
export async function holdsPasskeys(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

/** Keep the one-time code out of locator diagnostics and failed-test snapshots. */
export async function submitWithCode(submit: Locator, code: string) {
  await expect(submit).toBeEnabled();
  await submit.evaluate((button: HTMLButtonElement, value) => {
    const field = button.form?.elements.namedItem("code");
    if (!(field instanceof HTMLInputElement)) throw new Error("Missing enrollment code");
    field.value = value;
    try {
      button.click();
    } finally {
      field.value = "";
    }
  }, code);
}

async function expectSetupPending(page: Page) {
  expect((await page.context().cookies()).some(({ name }) => name === "prism3d_session")).toBe(false);
  await expectUnauthorized(page.request, ["/api/session/permissions", "/api/people"]);
  const choices = await page.request.get("/api/sign-in", { maxRedirects: 0 });
  expect(choices.status()).toBe(200);
  expect(await choices.json()).toMatchObject({ setup: true, passkeys: true });
}

type CheckPendingSetup = (device: Awaited<ReturnType<typeof holdsPasskeys>>, makePasskey: Locator) => Promise<void>;

/** Only the composed release exercises cancellation before accepting the prompt. */
export async function setUpWorkshop(page: Page, code: string, checkPending?: CheckPendingSetup) {
  await expectUnauthorized(page.request, ["/api/session/permissions", "/api/people", "/api/identity-providers"]);
  await expectLogin(page, "/");
  await expect(page.getByRole("heading", { name: "Set up this workshop" })).toBeVisible();
  const device = await holdsPasskeys(page);
  const origin = new URL(page.url()).origin;
  await expect(page.getByRole("textbox", { name: "Setup code" })).toBeVisible();
  await page.getByRole("textbox", { name: "Your name" }).fill("Ada");
  const submitted = page.waitForRequest(
    (request) => request.method() === "POST" && request.url() === `${origin}/login/join`,
  );
  await submitWithCode(page.getByRole("button", { name: "Set up with Sandbox" }), code);
  expect(await (await submitted).headerValue("origin")).toBe(origin);

  await expect(page.getByRole("heading", { name: "Add a passkey on this browser" })).toBeVisible();
  const pending = new URL(page.url());
  expect(pending.origin).toBe(origin);
  expect(pending.pathname).toBe("/login");
  expect(pending.hash).toBe("");
  expect([...pending.searchParams.keys()].sort()).toEqual(["next", "setup"]);
  expect(pending.searchParams.get("next")).toBe("/");
  const setup = pending.searchParams.get("setup");
  if (!setup || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(setup)) {
    throw new Error("Expected a setup UUID after the provider redirect");
  }
  const makePasskey = page.getByRole("button", { name: "Make a passkey", exact: true });
  await expect(makePasskey).toBeEnabled();
  await expectSetupPending(page);
  if (checkPending) {
    await checkPending(device, makePasskey);
    await expect(page).toHaveURL(pending.href);
    await expectSetupPending(page);
  }
  await makePasskey.click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  const roster = await page.request.get("/api/people");
  expect(roster.status()).toBe(200);
  const { you, people }: { you: unknown; people: unknown } = await roster.json();
  if (typeof you !== "string") throw new Error("Missing first Admin profile");
  expect(people).toMatchObject([
    { id: you, name: "Ada", workshop_role: "admin", sign_ins: ["Sandbox"], passkeys: [{ id: expect.any(String) }] },
  ]);
  return you;
}

/** Signs in as Ada through the sandbox issuer, which global setup linked to her, and opens the workshop. */
export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByRole("link", { name: "Continue with Sandbox" }).click();
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
}
