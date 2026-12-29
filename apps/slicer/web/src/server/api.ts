import { digestOf } from "@prism3d/shared/cad/result";
import { isRecord } from "@prism3d/shared/cad/shape";
import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import { readToolpathOriginal } from "../toolpath/response";
import {
  type Checksum,
  type Encoding,
  type Job,
  type JobId,
  type PlateId,
  type Profile,
  type ResultFile,
  readJob,
  readProfiles,
  type Source,
} from "./wire";

const owner = { id: "slicer" };
const JOB_POLL_MS = 1_000;
// Library and the editor can open while the optional server worker is still verifying its runtime.
const CATALOG_POLL_MS = 10_000;
const jsonHeaders = { "content-type": "application/json" };
export const RESULT_GROUP_LIMIT = 16;

type Refusal = { readonly status: "refused"; readonly code: string };
type ReadJob = { readonly status: "job"; readonly job: Job } | Refusal;

async function body(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined);
}

export const profiles: Resource<readonly Profile[]> = {
  owner,
  key: ["server-profiles"],
  staleTime: 0,
  pollWhileDisconnected: CATALOG_POLL_MS,
  async read({ request }) {
    const response = await request("profiles", { redirect: "error" });
    if (response.status === 404 || response.status === 503) return [];
    const entries = response.ok ? readProfiles(await body(response)) : undefined;
    if (!entries) throw new Error("Could not read server slicer profiles");
    return entries;
  },
};

export interface JobAddress {
  readonly id: JobId;
  readonly plate: PlateId;
}

export interface Submission extends JobAddress {
  readonly source: Source;
  readonly profile: Profile;
  readonly encoding: Encoding;
  readonly file: Blob;
  readonly signal: AbortSignal;
}

export async function checksum(file: Blob): Promise<Checksum> {
  const hex = digestOf(new Uint8Array(await file.arrayBuffer()));
  return Array.from({ length: 32 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

async function answer(response: Response, { id, plate }: JobAddress): Promise<ReadJob> {
  const value = await body(response);
  if (!response.ok) {
    const code = isRecord(value) ? value["code"] : undefined;
    return { status: "refused", code: typeof code === "string" ? code : `http_${response.status}` };
  }
  const job = readJob(value, id, plate);
  return job ? { status: "job", job } : { status: "refused", code: "invalid_reply" };
}

function jobPath(id: JobId) {
  return `jobs/${encodeURIComponent(id)}`;
}

export function downloadPath({ id, plate }: JobAddress) {
  return `${jobPath(id)}/${encodeURIComponent(plate)}/download`;
}

export function archiveDownloadPath(plates: readonly (JobAddress & { readonly number: number })[]) {
  const items = new URLSearchParams();
  for (const { number, id, plate } of plates) items.append("item", `${number}:${id}:${plate}`);
  return `results/download?${items}`;
}

export const submit: Mutation<Submission, ReadJob> = {
  owner,
  transient: true,
  record: ({ id }) => ["server-job", id],
  async write(input, { request }) {
    const { id, plate, profile, source, encoding, file, signal } = input;
    signal.throwIfAborted();
    const digest = await checksum(file);
    const form = new FormData();
    form.set(
      "plan",
      JSON.stringify({
        request: {
          id,
          source,
          printer: { target: profile.target },
          choice: profile.server,
          settings: profile.settings,
        },
        plates: [{ id: plate, encoding, input_bytes: file.size, checksum: digest }],
      }),
    );
    form.set(plate, file, encoding === "stl" ? "plate.stl" : "plate.3mf");
    return answer(
      await request("jobs", {
        method: "POST",
        body: form,
        headers: { "x-prism3d-upload": "1" },
        redirect: "error",
        signal,
      }),
      input,
    );
  },
};

export function jobStatus(address: JobAddress): Resource<ReadJob> {
  return {
    owner,
    key: ["server-job", address.id],
    oneVisit: true,
    staleTime: 0,
    pollWhileDisconnected: JOB_POLL_MS,
    async read({ request }) {
      return answer(await request(jobPath(address.id), { redirect: "error" }), address);
    },
  };
}

interface Cancellation extends JobAddress {
  readonly attempt: string;
}

export const cancel: Mutation<Cancellation, ReadJob> = {
  owner,
  transient: true,
  record: ({ id }) => ["server-job", id],
  async write(input, { request }) {
    const response = await request(jobPath(input.id), {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ attempt: input.attempt, change: "cancel" }),
      redirect: "error",
    });
    return answer(response, input);
  },
};

async function previewBytes(request: RequestContext["request"], address: JobAddress, expected: ResultFile) {
  const response = await request(downloadPath(address), { redirect: "error" });
  if (!response.ok) return "unavailable";
  const file = await readToolpathOriginal(response);
  if (typeof file === "string") return file;
  if (file.size !== expected.size) return "unavailable";
  const actual = await checksum(file);
  return actual.every((value, index) => value === expected.checksum[index]) ? file : "unavailable";
}

export function previewFile(
  address: JobAddress,
  expected: ResultFile,
): Resource<Blob | "unavailable" | "toolpath-large"> {
  return {
    owner,
    key: ["server-preview", address.id, address.plate],
    oneVisit: true,
    staleTime: 0,
    read: ({ request }) => previewBytes(request, address, expected),
  };
}
