import type { ReadValue } from "@prism3d/shared/runtime";
import type { PrinterModel } from "../../../fleet-data/printers";
import type { EditorHost } from "../local";
import { hostOwner, probe } from "../requests";
import { answer, type Problem } from "../view";
import { accountStatus, checking, chooseAccount, prusaPanel, signIn } from "./account-panels";
import { Submission, submitted } from "./added";
import {
  type Accounts,
  advertised,
  type Connection,
  captureReturn,
  type Discovery,
  enrollmentFailure,
  failure,
  readAccounts,
  stale,
  status,
} from "./api";
import { ReadbackError, runPrusa, type Task } from "./jobs";
import { revisedDiscovery, type Target } from "./results";
import { type Review, reviewPrinters, unsavedReview } from "./review";
import { AccountVisit } from "./visit";

type Panel =
  | { kind: "choose" }
  | Submission
  | { kind: "sign-in"; name: string; account?: Connection }
  | { kind: "manage"; account: Connection; discovery?: Discovery; review?: Review };
export class PrusaEditor {
  private readonly visit: AccountVisit;
  private value: ReadValue<Accounts> | undefined;
  private latest: Accounts | undefined;
  private panel: Panel = { kind: "choose" };
  private busy: Task["action"] | undefined;
  private error: Problem | undefined;
  private unavailable: "signed-out" | "failed" | undefined;
  private callback: ReturnType<typeof captureReturn> | undefined;
  private readonly route: string;

  constructor(
    private readonly host: EditorHost,
    returning: boolean,
    private readonly target?: Target,
  ) {
    this.route = host.runtime.apiBase("host")?.replace(/\/api\/$/, "/") ?? "/";
    if (returning) this.callback = captureReturn(host.document, this.route);
    this.visit = new AccountVisit(host, this.reset, this.receive);
    this.visit.refresh();
  }

  private reset = (reason: "refresh" | "leave") => {
    this.value = this.latest = this.unavailable = this.busy = this.error = undefined;
    if (reason === "leave" || this.panel.kind !== "submitted") this.panel = { kind: "choose" };
    this.host.update();
  };

  dispose = () => this.visit.dispose();
  private receive = (value: ReadValue<Accounts>) => {
    this.value = value;
    if (this.panel.kind === "submitted" && !this.panel.canKeep(value)) this.panel = { kind: "choose" };
    if (value.status === "ready") {
      this.latest = value.data;
      this.consume(value.data);
    }
    this.host.update();
  };

  private consume(accounts: Accounts) {
    const callback = this.callback;
    if (!callback) return;
    this.callback = undefined;
    const account = advertised(accounts, callback.id);
    if (account) void this.run({ action: "printers", account });
    else this.error = callback.id && accounts.enabled ? stale : callback.error;
  }

  private choose = (account?: Connection) => {
    if (this.busy) return;
    if (account?.status === "connected") void this.run({ action: "printers", account });
    else {
      this.panel = { kind: "sign-in", name: account?.name ?? "", ...(account && { account }) };
      this.error = undefined;
      this.host.update();
    }
  };

  private back = () => {
    if (this.busy) return;
    this.panel = { kind: "choose" };
    this.error = undefined;
    this.host.update();
  };

  private async run(task: Task) {
    const signal = this.visit.signal;
    if (!signal || this.busy) return;
    const previous = this.panel;
    this.busy = task.action;
    this.error = undefined;
    if (task.action === "printers") this.panel = { kind: "manage", account: task.account };
    if (task.action === "enroll") this.panel = task.submission;
    this.host.update();
    try {
      await this.perform(task, signal);
      // A tab refresh cancels reads, not a write already sent. Only update its own receipt.
      if (task.action === "enroll") task.submission.status = "added";
    } catch (error) {
      if (task.action === "enroll") this.restore(task.submission, previous, signal, error);
      if (!signal.aborted) await this.refused(task, signal, error);
    } finally {
      if (!signal.aborted) this.busy = undefined;
      this.host.update();
    }
  }

  private async perform(task: Task, signal: AbortSignal) {
    const { runtime, document } = this.host;
    const result = await runPrusa(runtime, signal, task);
    if (signal.aborted || result.action === "enroll") return;
    if (result.action === "connect") {
      if (result.url) document.defaultView?.location.assign(result.url);
      return;
    }
    if (this.panel.kind !== "manage") return;
    const { account } = this.panel;
    this.latest = result.accounts;
    const current = advertised(result.accounts, account.id, account.revision);
    if (!current) {
      this.panel = { kind: "choose" };
      this.error = stale;
      return;
    }
    this.panel.account = current;
    if (result.action === "printers") {
      this.panel.discovery = result.found;
      this.panel.review = { kind: "select", selected: new Set() };
    } else this.panel.review = { kind: "tested", checks: result.checks };
  }

  private restore(submission: Submission, previous: Panel, signal: AbortSignal, error: unknown) {
    if (this.panel !== submission) return;
    this.panel = signal.aborted ? { kind: "choose" } : previous;
    if (signal.aborted) this.error = failure(error, "enroll");
  }

  private async refused(task: Task, signal: AbortSignal, error: unknown) {
    const enrollment = task.action === "enroll" ? enrollmentFailure(error) : undefined;
    if (status(error, 401)) this.unavailable = "signed-out";
    else if (error instanceof ReadbackError) this.unavailable = "failed";
    else if (status(error, 409) && (!enrollment || enrollment.code === "prusa_local_already_shared"))
      await this.refreshConflict(task, signal, failure(error), enrollment);
    else this.error = enrollment ?? failure(error, task.action);
  }

  private async refreshConflict(task: Task, signal: AbortSignal, problem: Problem, enrollment?: Problem) {
    try {
      const accounts = await probe(this.host.runtime, hostOwner, signal, readAccounts);
      if (signal.aborted) return;
      this.latest = accounts;
      const account = advertised(accounts, task.account?.id, task.account?.revision);
      if (account && (task.action === "test-printers" || task.action === "enroll")) {
        this.panel = { kind: "manage", account };
        this.error = enrollment ?? {
          code: "printers_changed",
          message: "Printer access or availability changed. Check for printers again before adding them.",
        };
      } else {
        this.panel = { kind: "choose" };
        this.error = problem;
      }
    } catch (error) {
      if (!signal.aborted) this.unavailable = status(error, 401) ? "signed-out" : "failed";
    }
  }

  render(models?: ReadValue<PrinterModel[]>) {
    return prusaPanel({
      title: this.target ? `Link Prusa Connect to ${this.target.name}` : "Prusa · Prusa Connect",
      saving: this.panel.kind === "submitted" && this.panel.status === "saving",
      unsaved: unsavedReview(this.panel),
      close: () => this.host.close(),
      error: this.error,
      content: this.content(models),
    });
  }

  private content(models?: ReadValue<PrinterModel[]>) {
    const { host, latest, value } = this;
    const close = () => host.close();
    const override = host.runtime.session ? this.unavailable : "signed-out";
    const notice = accountStatus(value, latest, override, this.route, close, this.visit.refresh);
    if (notice || !latest) return notice;
    if (this.panel.kind === "submitted") return submitted(this.panel, close);
    if (this.panel.kind === "manage") return this.manage(this.panel, models);
    if (this.panel.kind === "sign-in") return this.signIn(latest, this.panel.account);
    if (!latest.connections.length) return this.signIn(latest);
    return chooseAccount(latest, this.choose, close);
  }

  private signIn(accounts: Accounts, account?: Connection) {
    const name = this.panel.kind === "sign-in" ? this.panel.name : "";
    return signIn({
      id: this.host.id,
      accounts,
      account,
      name,
      busy: Boolean(this.busy),
      cancel: accounts.connections.length ? this.back : () => this.host.close(),
      setName: (name) => {
        this.panel = { kind: "sign-in", name, ...(account && { account }) };
        this.host.update();
      },
      connect: (name) => void this.run({ action: "connect", account, name }),
    });
  }

  private manage(panel: Extract<Panel, { kind: "manage" }>, models?: ReadValue<PrinterModel[]>) {
    const { account, discovery, review } = panel;
    if (discovery?.printers.length && review)
      return reviewPrinters(review, {
        id: this.host.id,
        account,
        discovery,
        busy: Boolean(this.busy),
        target: this.target,
        setup:
          !this.target && this.host.runtime.session?.access.role === "admin"
            ? { models: answer(models)?.filter(({ protocol }) => protocol === "prusalink") ?? [] }
            : undefined,
        close: () => this.host.close(),
        update: (next) => {
          panel.review = typeof next === "function" ? next(panel.review ?? review) : next;
          this.host.update();
        },
        revise: (checks) => {
          panel.discovery = revisedDiscovery(discovery, checks);
          panel.review = { kind: "select", selected: new Set(checks.keys()) };
          this.host.update();
        },
        test: (printers, prior) => void this.run({ action: "test-printers", account, printers, prior }),
        enroll: (printers, summary) =>
          void this.run({ action: "enroll", account, printers, submission: new Submission(account, summary) }),
      });
    const retry = () => void this.run({ action: "printers", account });
    return checking(account, Boolean(discovery), Boolean(this.busy), this.back, retry);
  }
}
