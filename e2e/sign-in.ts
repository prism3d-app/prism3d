import { execFileSync } from "node:child_process";
import { type APIRequestContext, expect, type Page } from "@playwright/test";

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

/** Sets up the first Admin against the sandbox issuer, without assuming any apps are installed. */
export async function setUpWorkshop(page: Page, code: string) {
  await expectUnauthorized(page.request, ["/api/session/permissions", "/api/people", "/api/identity-providers"]);
  await expectLogin(page, "/");
  await expect(page.getByRole("heading", { name: "Set up this workshop" })).toBeVisible();
  await page.getByRole("textbox", { name: "Setup code" }).fill(code);
  await page.getByRole("textbox", { name: "Your name" }).fill("Ada");
  await page.getByRole("button", { name: "Set up with Sandbox" }).click();
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
}

/** Signs in as Ada through the sandbox issuer, which global setup linked to her, and opens the workshop. */
export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByRole("link", { name: "Continue with Sandbox" }).click();
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
}
