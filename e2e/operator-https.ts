import { readFileSync } from "node:fs";
import { request } from "node:https";
import type { LookupFunction } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { required } from "./required";

const host = "workshop.example.test";

/** Resolve the operator's name privately, while still validating the TLS name and chain. */
const lookup: LookupFunction = (name, options, answer) => {
  if (name !== host) return answer(new Error("Unexpected DNS name"), "");
  if (options.all) return answer(null, [{ address: "127.0.0.1", family: 4 }]);
  return answer(null, "127.0.0.1", 4);
};

function client(origin: string, ca?: Buffer) {
  return (path: string, post?: { origin: string; body: string }) =>
    new Promise<{ status: number; body: string; cookies: number }>((resolve, reject) => {
      const req = request(
        new URL(path, origin),
        {
          ca,
          lookup,
          ...(post
            ? {
                method: "POST",
                headers: { Origin: post.origin, "Content-Type": "application/json" },
              }
            : {}),
        },
        (response) => {
          response.setEncoding("utf8");
          let body = "";
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              body,
              cookies: response.headers["set-cookie"]?.length ?? 0,
            }),
          );
          response.on("error", reject);
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("HTTPS request timed out")));
      req.end(post?.body);
    });
}

test("a trusted operator certificate reaches sign-in at exactly the configured origin", async () => {
  const port = required(process.env["PRISM3D_OPERATOR_HTTPS_PORT"], "the disposable HTTPS port");
  const directory = required(process.env["PRISM3D_OPERATOR_CERT_DIR"], "the disposable certificate directory");
  const code = required(process.env["PRISM3D_OPERATOR_SETUP_CODE"], "the disposable setup code");
  const origin = `https://${host}:${port}`;
  const ca = readFileSync(join(directory, "fullchain.pem"));
  const trusted = client(origin, ca);
  await expect.poll(async () => (await trusted("/login").catch(() => null))?.status).toBe(200);
  await expect(client(origin)("/login")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

  const path = "/login/passkey/join/options";
  const body = JSON.stringify({ code, name: "Fixture Admin" });
  const bareOrigin = `http://127.0.0.1:${port}`;
  const refused = await trusted(path, { origin: bareOrigin, body });
  expect(refused.status).toBe(403);
  expect(refused.cookies).toBe(0);
  const valid = await trusted(path, { origin, body });
  expect(valid.status).toBe(200);
  expect(valid.cookies).toBe(1);
  expect(JSON.parse(valid.body).publicKey.rp.id).toBe(host);
});
