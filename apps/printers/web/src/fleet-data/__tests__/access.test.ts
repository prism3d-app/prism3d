import { expect, test } from "bun:test";
import type { Access } from "@prism3d/shared/runtime";
import { canOperate } from "../access";
import { printer } from "./fixtures";

const admin: Access = { role: "admin", profile: "admin-fixture", version: 1 };
const user: Access = { role: "user", profile: "user-fixture", version: 1, printer_ids: ["allowed"] };

test("only Admin policy supplies access to an active observed job", () => {
  const active = printer({ id: "allowed", job_state: "printing" });
  expect(canOperate(admin, active)).toBe(true);
  expect(canOperate(user, active)).toBe(false);
});

test.each(["standby", "complete", "cancelled", "error"])(
  "Users may operate an idle %s printer within their grant",
  (job_state) => {
    const idle = printer({ id: "allowed", job_state });
    expect(canOperate(user, idle)).toBe(true);
    expect(canOperate(user, { ...idle, id: "other" })).toBe(false);
    expect(canOperate({ ...user, printer_ids: [] }, idle)).toBe(false);
    expect(canOperate({ ...user, printer_ids: null }, { ...idle, id: "other" })).toBe(true);
    expect(canOperate(user, { ...idle, id: "presentation-id" }, idle.id)).toBe(true);
  },
);

test("no User operation is offered with missing state or on an offline printer", () => {
  const idle = printer({ id: "allowed" });
  expect(canOperate(user, { ...idle, status: null })).toBe(false);
  expect(canOperate(user, { ...idle, status: "unavailable" })).toBe(false);
  expect(canOperate(user, { ...idle, job_state: null })).toBe(false);
  expect(canOperate(user, { ...idle, job_state: "paused" })).toBe(false);
});
