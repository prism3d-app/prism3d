import { afterEach, expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { SettingsSignIn } from "../sign-in";
import { cleanup, place, runtime, screen, settings, signInReturn, status } from "./fixture";

afterEach(cleanup);

function mount(context: SectionContext) {
  const element = document.createElement("settings-sign-in");
  if (!(element instanceof SettingsSignIn)) throw new Error("Sign-in is not registered");
  element.settings = context;
  return place(element);
}

test.each([false, true])(
  "an Admin sees configured providers and HTTPS help without a switch or policy probes (standalone: %s)",
  async (standaloneFilament) => {
    const reads: string[] = [];
    const section = mount(
      settings(
        async (url) => {
          reads.push(url);
          return Response.json([
            { id: "one", name: "Example Workshop", protocol: "oidc" },
            { id: "two", name: "Example Forge", protocol: "oauth2" },
          ]);
        },
        { standaloneFilament },
      ),
    );
    for (const name of ["Example Workshop", "Example Forge"]) {
      const provider = within(await screen.findByRole("article", { name }));
      expect(provider.queryAllByRole("button")).toHaveLength(0);
    }
    expect(screen.queryByRole("switch")).toBeNull();
    expect(reads).toEqual(["/api/identity-providers"]);
    const entries: unknown[] = [];
    section.addEventListener("learn-more", (event) => {
      if (event instanceof CustomEvent) entries.push(event.detail);
    });
    fireEvent.click(screen.getByRole("button", { name: "Set up HTTPS" }));
    expect(entries).toEqual(["help.https-address"]);
  },
);

test("an invalid provider response shows no partial list and a new visit can recover", async () => {
  const good = { id: "one", name: "Example", protocol: "oidc" };
  const context = settings(async () => Response.json([good, {}]));
  const section = mount(context);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unread");
  expect(screen.queryByRole("article")).toBeNull();
  section.remove();
  runtime().setSession(null);
  mount(settings(async () => Response.json([good])));
  await screen.findByRole("article", { name: good.name });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("an expired provider read returns to Settings without leaking fragments", async () => {
  const destination = await signInReturn("/settings?category=filament#clients", async () => {
    mount(settings(async () => status(401)));
  });
  expect(destination).toBe("/login?next=%2Fsettings%3Fcategory%3Dfilament");
  expect(screen.queryByRole("region")).toBeNull();
});

test("a User cannot read provider details", async () => {
  const reads: string[] = [];
  const section = mount(
    settings(
      async (path) => {
        reads.push(path);
        return status(403);
      },
      {},
      { profile: "user", role: "user", version: 1, printer_ids: null },
    ),
  );
  await section.updateComplete;
  expect(screen.queryByRole("region")).toBeNull();
  expect(reads).toEqual([]);
});
