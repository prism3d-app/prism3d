import { afterEach, expect } from "bun:test";
import { screen, waitFor, within } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import type { SettingsSession } from "../../../../../../../shared/web/src/settings";
import { cleanup, place, runtime, settings } from "../../sign-in/__tests__/fixture";
import { readStoreView, type StoreView } from "../address";
import { SettingsStores } from "../section";

export { click, enter, submit } from "../../sign-in/__tests__/fixture";

export const endpoint = "/api/settings/stores";
export const read = `GET ${endpoint}`;
export const create = `POST ${endpoint}`;
export const layer = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Layer Supply",
  homepage: "https://layer.invalid/shop",
};
export const bench = { id: "00000000-0000-4000-8000-000000000002", name: "Bench Supply", homepage: null };
export const member: SettingsSession["access"] = { role: "user", profile: "rowan", version: 1, printer_ids: [] };

afterEach(() => {
  cleanup();
  resetFakeApi();
});

export function open(body: unknown = [layer], view: StoreView = { kind: "list" }, access?: SettingsSession["access"]) {
  const api = fakeApi({ [read]: { body } });
  const element = new SettingsStores();
  element.view = view;
  element.settings = settings(
    globalThis.fetch,
    {
      stores: true,
      navigate(href) {
        const next = readStoreView(new URL(href, location.origin).searchParams);
        if (!next) throw new Error(`Invalid Stores destination: ${href}`);
        element.view = next;
      },
    },
    access,
  );
  place(element);
  return { api, element, runtime: runtime() };
}

export const row = (name: string) => screen.findByRole("listitem", { name });
export const directory = async () => within(await screen.findByRole("region", { name: "Stores" }));
export const enabled = async (name: string) => {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name });
  expect(button.disabled).toBe(false);
  return button;
};

export async function alert(code: string) {
  await waitFor(() => expect(screen.getByRole("alert").dataset["code"]).toBe(code));
}
