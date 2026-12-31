import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import {
  approvalOf,
  type HostedApproval,
  type HostedProof,
  type HostedProvider,
  newTabProof,
  REQUEST_TIMEOUT_MS,
  retryDelay,
} from "../../../../../../shared/web/src/hosted-approval";
import { host, json, listOf, record, SettingsReadError, text } from "../sign-in/session";

const PATH = "session/hosted-links";

export interface LinkedAccount {
  readonly id: string;
  readonly provider: HostedProvider | null;
}

export interface Accounts {
  readonly links: readonly LinkedAccount[];
  readonly fresh: boolean;
}

function isLink(value: unknown): value is LinkedAccount {
  if (!record(value) || !text(value["id"])) return false;
  const provider = value["provider"];
  return provider === null || provider === "google" || provider === "github";
}

export const linkedAccounts: Resource<Accounts | null> = {
  owner: host,
  key: ["hosted-links"],
  oneVisit: true,
  reportRefreshing: true,
  async read({ request, session }) {
    const response = await request(PATH, { headers: { "X-Filament-If-Profile": session.access.profile } });
    if (response.status === 404) return null;
    if (!response.ok) throw new SettingsReadError(response.status);
    const body = await json(response);
    if (!record(body) || !listOf(body["links"], isLink) || typeof body["fresh_local_proof"] !== "boolean") {
      throw new Error("Invalid hosted links");
    }
    return { links: body["links"], fresh: body["fresh_local_proof"] };
  },
};

export type DisconnectOutcome = "disconnected" | "local_proof" | "changed" | "unconfirmed";

export const disconnectAccount: Mutation<LinkedAccount, DisconnectOutcome> = {
  owner: host,
  record: () => linkedAccounts.key,
  transient: true,
  async write({ id }, context) {
    const response = await context
      .request(`${PATH}/${encodeURIComponent(id)}`, {
        method: "DELETE",
        mode: "same-origin",
        redirect: "error",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        headers: hostedHeaders(context),
      })
      .catch(() => null);
    if (response?.status === 200) {
      const body = await json(response);
      if (
        record(body) &&
        typeof body["ended_browsers"] === "number" &&
        Number.isSafeInteger(body["ended_browsers"]) &&
        body["ended_browsers"] >= 0
      )
        return "disconnected";
    }
    if (response?.status === 404) return "changed";
    if (response?.status === 422) {
      const body = await json(response);
      if (record(body) && body["code"] === "local_proof") return "local_proof";
    }
    return "unconfirmed";
  },
  effects(_outcome, _account, cache) {
    cache.invalidate(linkedAccounts.key);
  },
};

function hostedHeaders({ session }: RequestContext) {
  return {
    "X-Prism3D-Hosted-Action": "browser",
    "X-Filament-If-Profile": session.access.profile,
  };
}

type Start = { readonly kind: "start"; readonly provider: HostedProvider; readonly prompt: boolean };
export type Command = Start | { readonly kind: "poll" | "cancel"; readonly proof: HostedProof };
type Input = { readonly command: Command; readonly signal: AbortSignal };
export type Notice = "local_proof" | "link_conflict" | "unavailable" | "ended" | "cancelled" | "refused" | "busy";
export type Outcome =
  | { kind: "review"; proof: HostedProof; approval: HostedApproval }
  | { kind: "wait"; delay: number }
  | { kind: "notice"; code: Notice }
  | { kind: "linked" };

const unavailable = { kind: "notice", code: "unavailable" } as const;

function post(context: RequestContext, signal: AbortSignal, path: string, body: object) {
  return context.request(`${PATH}/${path}`, {
    method: "POST",
    mode: "same-origin",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    headers: {
      "Content-Type": "application/json",
      ...hostedHeaders(context),
    },
    body: JSON.stringify(body),
  });
}

async function failure(response: Response): Promise<Outcome> {
  if (response.status === 410) return { kind: "notice", code: "ended" };
  if (response.status === 403) return { kind: "notice", code: "refused" };
  if (response.status === 429) return { kind: "notice", code: "busy" };
  return refusal(response.status, await json(response));
}

function refusal(status: number, body: unknown): Outcome {
  if (!record(body)) return unavailable;
  if (status === 422 && body["code"] === "local_proof") return { kind: "notice", code: "local_proof" };
  if (status === 409 && body["code"] === "link_conflict") return { kind: "notice", code: "link_conflict" };
  return unavailable;
}

async function assertion(value: unknown, signal: AbortSignal) {
  if (!record(value) || !text(value["ceremony"])) return null;
  const options = value["publicKey"];
  if (!record(options) || !text(options["challenge"])) return null;
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON({ ...options, challenge: options["challenge"] });
  const credential = await navigator.credentials.get({ publicKey, signal });
  if (!(credential instanceof PublicKeyCredential)) return null;
  return { ceremony: value["ceremony"], credential: credential.toJSON() };
}

async function start(command: Start, signal: AbortSignal, context: RequestContext): Promise<Outcome> {
  const tab_proof = newTabProof();
  const request = { provider: command.provider, tab_proof };
  let proof: Awaited<ReturnType<typeof assertion>> | undefined;
  if (command.prompt) {
    const options = await post(context, signal, "options", request);
    if (options.status !== 200) return failure(options);
    const prompt = AbortSignal.any([context.signal, signal]);
    proof = await assertion(await json(options), prompt).catch(() => null);
    if (!proof) return { kind: "notice", code: "local_proof" };
  }
  const response = await post(context, signal, "start", { ...request, proof });
  if (response.status !== 201) return failure(response);
  const data = await json(response);
  const approval = approvalOf(record(data) ? data : null, tab_proof);
  if (!approval) return unavailable;
  return { kind: "review", approval, proof: { id: approval.id, tab_proof } };
}

async function poll(response: Response): Promise<Outcome> {
  if (response.status === 202 || response.status === 429) {
    return { kind: "wait", delay: retryDelay(response.headers.get("Retry-After")) };
  }
  if (response.status !== 200) return failure(response);
  const body = await json(response);
  if (!record(body) || !text(body["linked"]) || !body["linked"]) return unavailable;
  return { kind: "linked" };
}

async function send({ command, signal }: Input, context: RequestContext): Promise<Outcome> {
  if (command.kind === "start") return start(command, signal, context);
  const response = await post(context, signal, command.kind, command.proof);
  if (command.kind === "poll") return poll(response);
  return response.status === 204 ? { kind: "notice", code: "cancelled" } : unavailable;
}

export const linkAccount: Mutation<Input, Outcome> = {
  owner: host,
  transient: true,
  record: () => linkedAccounts.key,
  write(input, context) {
    // A lost poll or cancellation reply may follow a committed link.
    return send(input, context).catch(() => unavailable);
  },
  effects(outcome, _input, cache) {
    if (outcome.kind === "linked" || outcome.kind === "notice") cache.invalidate(linkedAccounts.key);
  },
};
