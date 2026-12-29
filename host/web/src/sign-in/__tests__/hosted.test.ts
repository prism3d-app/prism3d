import { afterEach, expect, jest, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import { mountSignIn } from "../mount";
import { bytes } from "../passkey";

const reviewUrl = "https://identity.example/approvals/show/opaque-handle";
const startPath = "/login/hosted/start";
const pollPath = "/login/hosted/poll";
const cancelPath = "/login/hosted/cancel";

afterEach(() => {
  jest.useRealTimers();
  resetFakeApi();
});

function approval(review = reviewUrl, expiresIn = 60) {
  return {
    status: 201,
    body: {
      id: "pending-operation",
      review_url: review,
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
      comparison_code: "123456",
    },
  };
}

function open() {
  history.replaceState(null, "", "/login?next=%2Fworkspace%2Flibrary%3Fview%3Dfiles%23private");
  const api = fakeApi({
    "GET /api/sign-in": {
      body: { hosted: true, passkeys: true, setup: false, providers: [{ id: "google", name: "Google" }] },
    },
    [`POST ${startPath}`]: approval(),
  });
  const page = mountSignIn(document.body);
  return { api, page };
}

function proofOf(body: unknown) {
  if (typeof body !== "object" || !body || !("tab_proof" in body) || typeof body.tab_proof !== "string") {
    throw new Error("Expected a tab proof in the JSON request");
  }
  return body.tab_proof;
}

async function advance(milliseconds: number) {
  jest.advanceTimersByTime(milliseconds);
  await setImmediate();
}

test("a hosted review is an explicit isolated link while the original tab polls with a private proof", async () => {
  jest.useFakeTimers();
  const { api, page } = open();
  api.route(`POST ${startPath}`, (_sent, init) => {
    expect(init?.mode).toBe("same-origin");
    expect(init?.credentials).toBe("same-origin");
    expect(init?.redirect).toBe("error");
    expect(init?.cache).toBe("no-store");
    return approval();
  });
  api.route(`POST ${pollPath}`, { status: 202 });
  const google = await screen.findByRole("button", { name: "Continue with Google" });
  const direct = screen.getByRole("link", { name: "Continue with Google (workshop-configured)" });
  expect(new URL(direct.getAttribute("href") ?? "", location.origin).pathname).toBe("/login/start");
  const remember = screen.getByRole<HTMLInputElement>("checkbox", { name: "Remember this browser for 14 days" });
  expect(remember.checked).toBe(false);
  remember.click();
  google.click();
  google.click();
  expect(fireEvent.click(direct)).toBe(false);
  const link = await screen.findByRole("link", { name: "Open review in a new tab" });
  expect(link.getAttribute("href")).toBe(reviewUrl);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")?.split(" ")).toEqual(["noopener", "noreferrer"]);
  expect(document.activeElement).toBe(link);
  expect(screen.getByText("123456")).toBeTruthy();
  expect(api.navigations()).toEqual([]);

  const starts = api.sent("POST", startPath);
  const tabProof = proofOf(starts[0]?.body);
  expect(/^[A-Za-z0-9_-]{43}$/.test(tabProof)).toBe(true);
  expect(bytes(tabProof)).toHaveLength(32);
  expect(starts.map(({ body }) => body)).toEqual([
    { provider: "google", tab_proof: tabProof, remember: true, next: "/workspace/library?view=files" },
  ]);
  expect(page.innerHTML).not.toContain(tabProof);
  expect(location.href).not.toContain(tabProof);
  expect(starts[0]?.query).toBe("");
  expect(starts[0]?.headers.get("X-Prism3D-Hosted-Action")).toBe("browser");

  await advance(1000);
  expect(api.sent("POST", pollPath)).toHaveLength(0);
  await advance(1000);
  expect(api.sent("POST", pollPath)).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Open review in a new tab" })).toBe(link);

  api.route(`POST ${pollPath}`, { status: 429, headers: { "Retry-After": "4" } });
  await advance(2000);
  expect(screen.getByText("Waiting to check approval again…")).toBeTruthy();
  await advance(3000);
  expect(api.sent("POST", pollPath)).toHaveLength(2);
  api.route(`POST ${pollPath}`, { body: { next: "/workspace/library?view=files#ignored" } });
  await advance(1000);
  expect(api.navigations()).toEqual([`${location.origin}/workspace/library?view=files`]);
  for (const sent of api.sent("POST", pollPath)) {
    expect(sent.body).toEqual({ id: "pending-operation", tab_proof: tabProof });
    expect(sent.query).toBe("");
    expect(sent.headers.get("X-Prism3D-Hosted-Action")).toBe("browser");
  }
});

test.each([false, true])("the same visible checkbox sends remember=%s for returning passkeys", async (checked) => {
  const { api } = open();
  api.route("POST /login/passkey/options", { status: 503 });
  const remember = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Remember this browser for 14 days" });
  if (checked) remember.click();
  screen.getByRole("button", { name: "Sign in with a passkey" }).click();
  await screen.findByRole("alert");
  expect(api.sent("POST", "/login/passkey/options").map(({ body }) => body)).toEqual([{ remember: checked }]);
});

test.each([
  [429, "rate-limited"],
  [403, "refused"],
  [410, "ended"],
  [503, "unavailable"],
] as const)("a start failure (%s) leaves a local passkey and a new hosted attempt available", async (status, error) => {
  const { api } = open();
  api.route(`POST ${startPath}`, { status, body: { error: "raw server error" } });
  (await screen.findByRole("button", { name: "Continue with GitHub" })).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(`hosted-${error}`);
  expect(screen.queryByText("raw server error")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sign in with a passkey" }).disabled).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue with GitHub" }).disabled).toBe(false);
  expect(api.sent("POST", pollPath)).toEqual([]);
});

test("an already expired start reply cannot expose a review link", async () => {
  const { api } = open();
  api.route(`POST ${startPath}`, approval(reviewUrl, -1));
  (await screen.findByRole("button", { name: "Continue with Google" })).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("hosted-ended");
  expect(screen.queryByRole("link", { name: "Open review in a new tab" })).toBeNull();
  expect(api.sent("POST", pollPath)).toHaveLength(0);
});

test("cancelling an in-flight poll ignores the old result and retries with a fresh tab proof", async () => {
  jest.useFakeTimers();
  const { api } = open();
  const late = Promise.withResolvers<{ body: object }>();
  api.route(`POST ${pollPath}`, () => late.promise);
  api.route(`POST ${cancelPath}`, { status: 204 });
  const github = await screen.findByRole("button", { name: "Continue with GitHub" });
  github.click();
  await screen.findByRole("link", { name: "Open review in a new tab" });
  await advance(2000);
  const [poll] = api.sent("POST", pollPath);
  expect(poll).toBeDefined();
  screen.getByRole("button", { name: "Cancel online sign-in" }).click();
  await screen.findByText("Online sign-in cancelled.");
  const [cancel] = api.sent("POST", cancelPath);
  expect(cancel?.body).toEqual(poll?.body);
  expect(cancel?.headers.get("X-Prism3D-Hosted-Action")).toBe("browser");
  expect(document.activeElement).toBe(github);
  github.click();
  late.resolve({ body: { next: "/stale" } });
  await screen.findByRole("link", { name: "Open review in a new tab" });
  const proofs = api.sent("POST", startPath).map(({ body }) => proofOf(body));
  expect(new Set(proofs).size).toBe(2);
  expect(api.navigations()).toEqual([]);
});

test("absolute expiry releases local sign-in without waiting out a server-directed polling delay", async () => {
  jest.useFakeTimers();
  const { api } = open();
  api.route(`POST ${startPath}`, approval(reviewUrl, 5));
  api.route(`POST ${pollPath}`, { status: 429, headers: { "Retry-After": "60" } });
  (await screen.findByRole("button", { name: "Continue with Google" })).click();
  await screen.findByRole("link", { name: "Open review in a new tab" });
  await advance(5000);
  expect(screen.getByRole("alert").dataset["error"]).toBe("hosted-ended");
  expect(screen.queryByText("123456")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sign in with a passkey" }).disabled).toBe(false);
  expect(api.sent("POST", pollPath)).toHaveLength(1);
});

test("a provider outage during approval still allows an unchecked local passkey attempt", async () => {
  jest.useFakeTimers();
  const { api } = open();
  api.route(`POST ${pollPath}`, { status: 503 });
  (await screen.findByRole("button", { name: "Continue with Google" })).click();
  await screen.findByRole("link", { name: "Open review in a new tab" });
  await advance(2000);
  expect(screen.getByRole("alert").dataset["error"]).toBe("hosted-unavailable");
  expect(screen.queryByRole("link", { name: "Open review in a new tab" })).toBeNull();
  screen.getByRole("button", { name: "Sign in with a passkey" }).click();
  expect(api.sent("POST", "/login/passkey/options")[0]?.body).toEqual({ remember: false });
});

test("leaving the page aborts a late start and clears private form values", async () => {
  const { api } = open();
  const late = Promise.withResolvers<ReturnType<typeof approval>>();
  let abandoned: AbortSignal | null | undefined;
  api.route(`POST ${startPath}`, (_request, init) => {
    abandoned = init?.signal;
    return late.promise;
  });
  const google = await screen.findByRole("button", { name: "Continue with Google" });
  fireEvent.click(screen.getByText("Have an invite code?"));
  const code = screen.getByRole<HTMLInputElement>("textbox", { name: "Invite code" });
  code.value = "PRIVATE";
  const remember = screen.getByRole<HTMLInputElement>("checkbox");
  remember.click();
  google.click();
  window.dispatchEvent(new Event("pagehide"));
  expect(code.value).toBe("");
  expect(remember.checked).toBe(false);
  expect(abandoned?.aborted).toBe(true);
  late.resolve(approval());
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue with Google" }).disabled).toBe(false),
  );
  expect(screen.queryByRole("link", { name: "Open review in a new tab" })).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("cancel during start does not send a guessed request ID or reopen a late review", async () => {
  const { api } = open();
  const late = Promise.withResolvers<ReturnType<typeof approval>>();
  api.route(`POST ${startPath}`, () => late.promise);
  (await screen.findByRole("button", { name: "Continue with Google" })).click();
  (await screen.findByRole("button", { name: "Cancel online sign-in" })).click();
  await screen.findByText("Online sign-in cancelled.");
  late.resolve(approval());
  await setImmediate();
  expect(api.sent("POST", cancelPath)).toHaveLength(0);
  expect(screen.queryByRole("link", { name: "Open review in a new tab" })).toBeNull();
});
