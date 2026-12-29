import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import {
  type Accounts,
  authorization,
  type Enrollment as BaseEnrollment,
  type Connection,
  type Printer,
  PrusaError,
  printerChecks,
  printerDiscovery,
  problemCode,
  savedAccounts,
} from "../../../settings/prusa-responses";
import { hostOwner, post, responseBody } from "../requests";
import type { Problem } from "../view";
import type { Task } from "./jobs";

export type {
  Accounts,
  Check,
  Checks,
  Connection,
  Discovery,
  Passed,
  Printer,
} from "../../../settings/prusa-responses";

type WorkshopLink = {
  address: string;
  token: string;
  model: string;
  name: string;
  location: string | null;
  camera?: string;
  share_with_workshop: true;
};

export type Enrollment = BaseEnrollment &
  ({ local?: never; buddy_camera?: string } | { local: WorkshopLink; buddy_camera?: never });

const path = "connected-accounts/prusa";
const returnMessages = new Map([
  ["cancelled", "Prusa sign-in was cancelled."],
  ["duplicate", "That Prusa account or connection name is already in use on your profile."],
  ["failed", "Could not finish Prusa sign-in. Try again."],
  ["limited", "Prusa reached its request limit. Try again later."],
  ["rejected", "Prusa rejected access. Check your account permissions and try again."],
  ["stale", "The saved Prusa connection changed. Review your accounts and try again."],
]);

export const stale = {
  code: "stale",
  message: "The saved Prusa connection changed. Review your accounts and try again.",
};

type Return = { id?: string; error?: Problem };

/** The return selects an advertised account, never proves access or approves a printer. */
export function captureReturn(document: Document, route: string): Return {
  const window = document.defaultView;
  if (!window) return {};
  const url = new URL(window.location.href);
  const { searchParams: params } = url;
  const outcomes = params.getAll("prusa");
  const ids = params.getAll("prusa_id");
  const valid = outcomes.length === 1 && !params.has("community") && !params.has("category") && url.pathname === route;
  if (outcomes.length || ids.length) {
    params.delete("prusa");
    params.delete("prusa_id");
    window.history.replaceState(window.history.state, "", url);
  }
  if (!valid) return {};
  const [code] = outcomes;
  const [id] = ids;
  if (code === "connected" && ids.length === 1 && id) return { id };
  const message = code && returnMessages.get(code);
  return code && message ? { error: { code, message } } : {};
}

export function advertised(accounts: Accounts, id: string | undefined, revision?: string) {
  return accounts.enabled && id
    ? accounts.connections.find(
        (account) =>
          account.id === id &&
          account.status === "connected" &&
          (revision === undefined || revision === account.revision),
      )
    : undefined;
}

export async function readAccounts({ request }: RequestContext): Promise<Accounts> {
  const response = await request(path, { redirect: "error" });
  if (response.status === 404) {
    return { enabled: false, connections: [], unavailable: "Prusa Connect is not available on this server." };
  }
  const { enabled, connections } = await savedAccounts(response);
  return enabled
    ? { enabled, connections }
    : { enabled, connections, unavailable: "Prusa Connect needs a working settings key on the workshop server." };
}

let visit = 0;

export function accountsResource(): Resource<Accounts> {
  return { owner: hostOwner, key: [path, "editor", ++visit], staleTime: Infinity, oneVisit: true, read: readAccounts };
}

export const accountRecord = (account?: Connection) => [path, account?.id ?? "new"];

async function action(context: RequestContext, name: string, body: object) {
  const response = await post(context, `${path}/${name}`, body, true);
  if (!response.ok) throw new PrusaError(response.status, problemCode(await responseBody(response)));
  return response;
}

function target({ id, revision }: Connection) {
  return { id, revision };
}

export async function connect(context: RequestContext, name: string, account?: Connection) {
  return authorization(
    await action(context, "connect", { name, return_to: "printers", ...(account && target(account)) }),
  );
}

export async function discovery(context: RequestContext, account: Connection) {
  return printerDiscovery(await action(context, "printers", target(account)));
}

export async function checkPrinters(context: RequestContext, account: Connection, selected: Printer[]) {
  const printers = selected.map(({ id, organization_id }) => ({ id, organization_id }));
  return printerChecks(await action(context, "test-printers", { ...target(account), printers }), selected);
}

export async function enroll(context: RequestContext, account: Connection, printers: Enrollment[]) {
  const response = await action(context, "enroll", { ...target(account), printers });
  if (response.status !== 204) throw new PrusaError(response.status);
}

export function status(error: unknown, status: number) {
  return error instanceof PrusaError && error.status === status;
}

const enrollmentFailures = new Map([
  ["prusa_enrollment_invalid", "Go back and check the printer and connection details."],
  ["prusa_share_required", "Go back and confirm sharing the PrusaLink connection with the workshop."],
  ["prusalink_address", "Go back and check the PrusaLink address."],
  ["prusalink_token", "Go back and enter the PrusaLink API key."],
  ["prusalink_model", "Go back and choose a PrusaLink model."],
  ["prusalink_name", "Go back and check the shared printer name."],
  ["prusalink_location", "Go back and check the shared printer location."],
  ["prusa_buddy_camera", "Go back and enter the Buddy3D camera’s private IPv4 address."],
  ["prusa_camera_scope", "Go back and check whether the camera is private or shared."],
  ["prusa_camera_url", "Go back and check the shared camera URL or Buddy3D IP."],
  [
    "prusalink_address_in_use",
    "A workshop printer already uses this address. Go back and check the PrusaLink address.",
  ],
  [
    "prusalink_ambiguous",
    "Multiple workshop printers reported the same hardware. Resolve the duplicate or add Prusa Connect only.",
  ],
  ["prusa_identity_mismatch", "PrusaLink reported a different printer. Go back and check its address."],
  [
    "prusa_cloud_identity_missing",
    "Prusa Connect couldn’t verify this printer’s identity. Go back and add it without PrusaLink.",
  ],
  [
    "prusa_local_identity_missing",
    "PrusaLink couldn’t verify this printer’s identity. Go back and check its firmware and API key.",
  ],
  [
    "prusalink_auth",
    "PrusaLink rejected the API key. Go back and check the key, or use HTTPS if the printer doesn’t support Digest authentication.",
  ],
  [
    "prusalink_unavailable",
    "Couldn’t reach PrusaLink. Make sure the printer is online, then retry or go back to change its address.",
  ],
  [
    "prusa_local_already_shared",
    "This printer is now shared with the workshop. Check the printer again before linking it.",
  ],
]);

export function enrollmentFailure(error: unknown): Problem | undefined {
  if (!(error instanceof PrusaError)) return undefined;
  if (error.status === 403)
    return {
      code: "admin_required",
      message: "You need workshop admin access to set up a local connection or camera.",
    };
  const { code } = error;
  const message = code && enrollmentFailures.get(code);
  return message && code ? { code, message } : undefined;
}

const failures: Record<number, Problem> = {
  403: { code: "address", message: "Open the workshop at its configured address before connecting to Prusa." },
  409: stale,
  422: { code: "name", message: "Choose a Prusa connection name of 1 to 60 characters." },
  429: { code: "limited", message: "Prusa reached its request limit. Try again later." },
  503: { code: "setup", message: "Ask the workshop operator to check the Prusa setup and settings key." },
};

export function failure(error: unknown, action?: Task["action"]): Problem {
  if (status(error, 422) && (action === "test-printers" || action === "enroll"))
    return { code: "selection", message: "Check your printer selection, names and locations." };
  if (error instanceof PrusaError) {
    if (error.code === "prusa_duplicate")
      return { code: "duplicate", message: "That Prusa account or connection name is already in use on your profile." };
    if (error.code === "prusa_reconnect")
      return { code: "reconnect", message: "Sign-in expired. Reconnect your Prusa account." };
    if (error.code === "prusa_rejected")
      return { code: "rejected", message: "Prusa rejected access. Check your account permissions and try again." };
    const problem = failures[error.status];
    if (problem) return problem;
  }
  return { code: "unreachable", message: "Could not reach Prusa. Try again." };
}
