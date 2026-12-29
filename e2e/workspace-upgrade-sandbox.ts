import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { required } from "./required";

export function upgradeSandbox() {
  const project = process.env["COMPOSE_PROJECT_NAME"] ?? "";
  const port = Number(process.env["PRISM3D_E2E_PORT"]);
  if (
    !/^prism3d-e2e-workspace-upgrade-[a-f0-9]{8}$/.test(project) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === 8080
  ) {
    throw new Error("Use tools.e2e.sandbox workspace-upgrade");
  }
  return { project, baseURL: `http://localhost:${port}` };
}

const storage = "/var/lib/project-storage";

export function inspectLibraryOwner() {
  const { project } = upgradeSandbox();
  const [id, runningImage, labels, mounts] = execFileSync(
    "docker",
    [
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.Id}}\n{{.Config.Image}}\n{{json .Config.Labels}}\n{{json .Mounts}}",
      `${project}-projects-1`,
    ],
    { encoding: "utf8", timeout: 10_000 },
  ).split("\n");
  expect(JSON.parse(required(labels, "Compose labels"))).toMatchObject({
    "com.docker.compose.project": project,
    "com.docker.compose.service": "projects",
  });
  expect(JSON.parse(required(mounts, "Projects mounts"))).toContainEqual(
    expect.objectContaining({ Type: "volume", Name: `${project}_projects_storage`, Destination: storage }),
  );
  return { id: required(id, "Projects container ID"), image: runningImage };
}

const managed = `${storage}/library/.prism3d-storage`;
const legacy = `${storage}/library/.prism3d-projects`;

export function readMarker(container: string, kind: "managed" | "legacy") {
  return execFileSync("docker", ["exec", container, "cat", kind === "managed" ? managed : legacy], {
    timeout: 10_000,
  });
}

export function writeLegacyMarker(container: string, bytes: Buffer) {
  execFileSync("docker", ["exec", "-i", container, "tee", legacy], { input: bytes, timeout: 10_000 });
}

export async function replaceWithCandidate() {
  const { project } = upgradeSandbox();
  const prefix = [
    "compose",
    "--env-file",
    required(process.env["PRISM3D_E2E_UPGRADE_ENV"], "sandbox session key file"),
    "-p",
    project,
    "-f",
    "compose.yaml",
    "-f",
    "e2e/workspace-upgrade.compose.yaml",
    "-f",
    "e2e/screenshots.yaml",
  ];
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const run = promisify(execFile);
  try {
    // No down, volume migration, or fixture reload. Replace the processes on
    // the same mounts, leaving the remote browser container running.
    await run(
      "docker",
      [
        ...prefix,
        "up",
        "-d",
        "--no-build",
        "--pull",
        "never",
        "--force-recreate",
        "--wait",
        "--wait-timeout",
        "120",
        "workshop-schema",
        "prism3d",
        "projects",
        "proxy",
      ],
      // The Compose wait limit does not include stopping and replacing containers.
      { cwd, timeout: 200_000 },
    );
  } catch (error) {
    const { stdout } = await run(
      "docker",
      [...prefix, "logs", "--tail", "35", "workshop-schema", "prism3d", "projects"],
      { cwd, timeout: 10_000 },
    );
    console.error(stdout);
    throw error;
  }
}
