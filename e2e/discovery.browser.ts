import { expect, test } from "@playwright/test";

test("plain HTTP discovery returns the same directions without reflecting request data or redirecting", async ({
  request,
}) => {
  const response = await request.get("/", { maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]?.split(";")[0]).toBe("text/plain");
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(response.headers()["location"]).toBeUndefined();
  expect(response.headers()["set-cookie"]).toBeUndefined();
  const directions = await response.text();
  expect(directions.length).toBeGreaterThan(0);

  const supplied = await request.get("/?next=https://elsewhere.example&code=fixture-code", {
    headers: {
      Host: "workshop.example",
      "X-Forwarded-Host": "elsewhere.example",
      "X-Forwarded-Proto": "https",
      Cookie: "session=fixture",
    },
    maxRedirects: 0,
  });
  expect(supplied.status()).toBe(200);
  expect(await supplied.text()).toBe(directions);
  expect(supplied.headers()["location"]).toBeUndefined();
  expect(supplied.headers()["set-cookie"]).toBeUndefined();

  const head = await request.head("/", { maxRedirects: 0 });
  expect(head.status()).toBe(200);
  expect((await head.body()).length).toBe(0);
});

test("the discovery listener never serves workshop routes or accepts a write", async ({ request }) => {
  for (const [method, path] of [
    ["POST", "/"],
    ["GET", "/login"],
    ["POST", "/api/sign-in/start"],
    ["GET", "/api/session/permissions"],
    ["GET", "/api/printers/events"],
    ["GET", "/assets/workshop.js"],
  ] as const) {
    const response = await request.fetch(path, { method, maxRedirects: 0 });
    expect(response.status(), `${method} ${path}`).toBe(404);
    expect(response.headers()["location"]).toBeUndefined();
    expect(response.headers()["set-cookie"]).toBeUndefined();
    expect((await response.body()).length).toBe(0);
  }
});
