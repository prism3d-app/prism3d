import { test } from "@playwright/test";
import { verifyCadProviders } from "./cad-provider";
import { signIn } from "./sign-in";

test("installed Workshop scopes CAD provider turns, cancels work, and refuses lost access without fallback", async ({
  page,
  browser,
  baseURL,
}) => {
  await signIn(page);
  await verifyCadProviders(page, browser, baseURL);
});
