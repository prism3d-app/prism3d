import { expect, type Page } from "@playwright/test";
import { expectLogin } from "./sign-in";

/** Exercise real Host enrollment in a fresh sandbox without a hardware key. */
export async function enroll(page: Page, action: "Set up" | "Join", name: string, code: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.getByRole("textbox", { name: "Your name" }).fill(name);
  const submit = page.getByRole("button", { name: `${action} with a passkey`, exact: true });
  await expect(submit).toBeEnabled();
  // Keep the one-time code out of locator diagnostics and failed-test snapshots.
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

export async function joinWorkshop(admin: Page, user: Page, name: string, destination: string) {
  const invite = await admin.request.post("/api/people/invites");
  expect(invite.status()).toBe(201);
  const code: unknown = (await invite.json()).code;
  if (typeof code !== "string") throw new Error("Missing workshop invite");
  await expectLogin(user, destination);
  await user.getByText("Have an invite code?").click();
  await enroll(user, "Join", name, code);
  const bookmark = new URL(destination, user.url());
  await expect(user).toHaveURL(bookmark.pathname + bookmark.search);
  const permissions = await user.request.get("/api/session/permissions");
  expect(permissions.status()).toBe(200);
  const { role, profile, version } = await permissions.json();
  expect(role).toBe("user");
  if (typeof profile !== "string" || typeof version !== "number") throw new Error("Missing User grant");
  return { profile, version };
}

export async function suspendUser(admin: Page, profile: string, version: number) {
  const suspended = await admin.request.put(`/api/people/${profile}/access`, {
    data: { role: "user", suspended: true, printer_ids: null, version },
  });
  expect(suspended.status()).toBe(204);
  // A grant revision alone invalidates a session. Verify the Host actually suspended this User.
  const roster = await admin.request.get("/api/people");
  expect(roster.status()).toBe(200);
  expect(await roster.json()).toMatchObject({
    people: expect.arrayContaining([expect.objectContaining({ id: profile, workshop_role: "user", suspended: true })]),
  });
}
