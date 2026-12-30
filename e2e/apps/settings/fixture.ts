import { expect, type Page } from "@playwright/test";

export const currentBrowser = {
  id: "10000000-0000-4000-8000-000000000001",
  label: "Synced key",
  mode: "personal",
  created_at: "2026-12-20T11:00:00Z",
  deadline: "2027-01-03T11:00:00Z",
};

export const retentionOptions = {
  max_tiers: 4,
  max_graph_seconds: 31536000,
  max_pre_event_seconds: 3600,
  max_records: 800,
};

export async function openSettings(
  page: Page,
  role: "user" | "admin" = "user",
  ...capabilities: (
    | "climate"
    | "invoice-ai"
    | "notifications"
    | "capture"
    | "standalone-filament"
    | "devices"
    | "filament=stand-in"
    | "empty"
    | "conflict"
    | "changed"
    | "denied"
  )[]
) {
  const unexpected: string[] = [];
  await page.context().route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (method === "GET") {
      switch (pathname) {
        case "/api/session/permissions":
          return route.fulfill({
            headers: { "X-Prism3D-Browser-Mode": "personal" },
            json: { role, profile: "fixture", version: 1, ...(role === "user" && { printer_ids: null }) },
          });
        case "/api/people":
          return route.fulfill({ json: { you: "fixture", people: [], invites: [] } });
        case "/api/session/browsers":
          return route.fulfill({ json: { current: currentBrowser, others: [] } });
        case "/api/session/hosted-links":
          return route.fulfill({ status: 404 });
        case "/api/identity-providers":
          if (role === "admin") return route.fulfill({ json: [] });
          break;
        case "/api/sign-in":
          return route.fulfill({ json: { passkeys: true } });
        case "/api/settings/release-updates":
          if (role === "admin") return route.fulfill({ json: { enabled: false, installed: null, result: null } });
          break;
      }
    }
    unexpected.push(`${method} ${pathname}`);
    await route.abort();
  });
  await page.goto(capabilities.length ? `/settings?${capabilities.join("&")}` : "/settings");
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  return unexpected;
}
