import { afterEach, expect, jest, test } from "bun:test";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import { pollHosted, startHosted } from "../hosted-api";

const proof = { id: "operation", tab_proof: "tab-proof" };
const signal = new AbortController().signal;

afterEach(() => {
  jest.useRealTimers();
  resetFakeApi();
});

test.each([
  "/relative",
  "javascript:alert(1)",
  "http://identity.example/review",
  "https://user:pass@identity.example/review",
  `https://identity.example/review?broken=${proof.tab_proof}`,
])("does not present an unsafe review destination: %s", async (review_url) => {
  fakeApi({
    "POST /login/hosted/start": {
      status: 201,
      body: { review_url, id: "operation", expires_at: 10, comparison_code: "123456" },
    },
  });
  expect(await startHosted({ provider: "google", next: "/", remember: false }, proof.tab_proof, signal)).toEqual({
    kind: "unavailable",
  });
});

test("a malformed success is not authorization to navigate", async () => {
  fakeApi({ "POST /login/hosted/poll": { body: { next: 1 } } });
  expect(await pollHosted(proof, signal)).toEqual({ kind: "unavailable" });
});

test("a hosted return path cannot send the Workshop tab to another origin", async () => {
  fakeApi({ "POST /login/hosted/poll": { body: { next: "//identity.example/" } } });
  expect(await pollHosted(proof, signal)).toEqual({ kind: "finished", next: "/" });
});

test("rate limiting honors an HTTP-date retry without using an absolute local delay", async () => {
  jest.useFakeTimers();
  const date = new Date("2026-12-28T12:00:00Z");
  jest.setSystemTime(date);
  const retry = new Date(date.getTime() + 6000).toUTCString();
  fakeApi({ "POST /login/hosted/poll": { status: 429, headers: { "Retry-After": retry } } });
  expect(await pollHosted(proof, signal)).toEqual({ kind: "rate-limited", retryMs: 6000 });
});
