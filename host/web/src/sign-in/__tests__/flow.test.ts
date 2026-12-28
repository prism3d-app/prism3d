import { expect, test } from "bun:test";
import { joinError, loginPath, safeNext, shouldSkipSignIn, signInError, signInStart } from "../flow";

test("only a local return path other than sign-in is accepted", () => {
  expect(safeNext("/settings?category=filament#clients")).toBe("/settings?category=filament");
  const bookmark = "/workspace/library/projects/a%20b?q=%23blue%20part&view=files";
  expect(safeNext(bookmark)).toBe(bookmark);
  expect(safeNext("/workspace/library/projects/part%2Fone%252Ftwo?from=direct#revision-one")).toBe(
    "/workspace/library/projects/part%2Fone%252Ftwo?from=direct",
  );
  expect(loginPath("/settings?category=storage#secret")).toBe("/login?next=%2Fsettings%3Fcategory%3Dstorage");
  expect(loginPath("/settings?code=private")).toBe("/login?next=%2F");
  for (const invalid of [
    null,
    "javascript:alert(1)",
    "https://elsewhere.example",
    "//example.invalid",
    "/\\other",
    "/login",
    "/%6cogin/start",
    "/logout",
    "/overlay#secret",
    "/api/people",
    "/./another",
    "/path/%252e%252e/login",
    "/%252Fhost",
    "/%5cother",
    "/profile%0a",
    "/profile%ff",
    "/settings?category=general&access%5Ftoken=value",
    "/settings?TOKEN=value",
    "/settings?%2563ode=value",
    "/settings?state=value",
    "/x\ny",
    "/x\u0085y",
  ]) {
    expect(safeNext(invalid)).toBe("/");
  }
  expect(signInStart("abc", "/settings")).toBe("/login/start?provider=abc&next=%2Fsettings");
  expect(loginPath("/settings")).toBe("/login?next=%2Fsettings");
});

test("a local error classification never presents an inherited or unrecognized message", () => {
  for (const code of [null, "unrecognized", "constructor", "__proto__", "toString"])
    expect(signInError(code)).toBeNull();
  expect(signInError("denied")).toBe(signInError("unavailable"));
  expect(new Set(["denied", "unknown", "code"].map(signInError)).size).toBe(3);
  expect(["unknown", "code", "name", "denied", null].map(joinError)).toEqual([true, true, true, false, false]);
});

test("a lone provider does not bypass sign-in when there is another path or an error to address", () => {
  const one = { passkeys: false, providers: [{ id: "a", name: "A" }], setup: false };
  expect(shouldSkipSignIn(one, null, false)).toBe(true);
  expect(shouldSkipSignIn({ ...one, setup: true }, null, false)).toBe(false);
  expect(shouldSkipSignIn(one, "unrecognized", false)).toBe(false);
  expect(shouldSkipSignIn(one, null, true)).toBe(false);
  expect(shouldSkipSignIn({ ...one, providers: [...one.providers, { id: "b", name: "B" }] }, null, false)).toBe(false);
  expect(shouldSkipSignIn({ ...one, providers: [] }, null, false)).toBe(false);
  expect(shouldSkipSignIn({ ...one, passkeys: true }, null, false)).toBe(false);
});
