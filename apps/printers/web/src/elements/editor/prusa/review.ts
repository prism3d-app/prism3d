import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { PrinterModel } from "../../../fleet-data/printers";
import { button, checked, formOf } from "../view";
import type { Checks, Connection, Discovery, Enrollment, Printer } from "./api";
import { count, matches, outcomes, type Passed, skippedReason, type Target, wording } from "./results";
import { draft, enrollment, type PrinterDraft, printerFields, type Receipt, receipt } from "./setup";

type Reviewed = { checks: Checks; passed: Passed[] };
export type Review =
  | { kind: "select"; selected: ReadonlySet<Printer> }
  | { kind: "tested"; checks: Checks }
  | (Reviewed & { kind: "names"; drafts: PrinterDraft[] })
  | (Reviewed & { kind: "confirm"; drafts: PrinterDraft[]; printers: Enrollment[] })
  | (Reviewed & { kind: "added"; printers: Receipt[] });

export function added({ passed, checks, printers }: Extract<Review, { kind: "confirm" }>): Review {
  return { kind: "added", checks, passed, printers: printers.map(receipt) };
}

/** Printers the person has chosen, tested or named, but not added yet. */
export function unsavedReview({ review }: { kind: string; review?: Review }) {
  if (!review || review.kind === "added") return false;
  return review.kind !== "select" || review.selected.size > 0;
}

type Options = {
  id: string;
  account: Connection;
  discovery: Discovery;
  busy: boolean;
  route: string;
  target?: Target | undefined;
  setup: { models: PrinterModel[] } | undefined;
  update(review: Review | ((current: Review) => Review)): void;
  test(printers: Printer[], prior?: Checks): void;
  enroll(printers: Enrollment[]): void;
  close(): void;
  revise(checks: Checks): void;
};

function step(id: string, message: string) {
  return html`<p class="printers-editor-step" tabindex="-1" data-pe-focus=${id}>${message}</p>`;
}

function row(name: string, detail: string, link?: string) {
  return html`<div class="printers-editor-row"><span>${name}<small class="printers-editor-small">${detail}</small>
    ${link ? html`<strong class="printers-editor-small">${link}</strong>` : nothing}</span></div>`;
}

function groups(printers: Printer[]) {
  const grouped = new Map<string | null, Printer[]>();
  for (const printer of printers) {
    const group = grouped.get(printer.organization_id) ?? [];
    group.push(printer);
    grouped.set(printer.organization_id, group);
  }
  return grouped;
}

function summary({ model, online, state }: Printer) {
  return (
    [model, online === null ? null : online ? "Online" : "Offline", state].filter(Boolean).join(" · ") ||
    "Status unknown"
  );
}

function selection(review: Extract<Review, { kind: "select" }>, options: Options) {
  const { discovery, account, target, busy, close, test, update } = options;
  const { selected } = review;
  const available = discovery.printers.filter((printer) => !printer.already_added);
  const chosen = available.filter((printer) => selected.has(printer));
  const advice = target
    ? `Choose printers to test. Only a verified match for ${target.name} can be linked.`
    : "Choose the ones to add.";
  return html`${step("selection", `${count(discovery.printers.length)} found on ${account.name}. ${advice} Nothing changes until you confirm.${discovery.truncated ? " Partial list. Prusa returned more results than Prism3D can show." : ""}`)}
    ${row("Your connection", `${account.name} · No extra key needed`)}
    ${Array.from(groups(discovery.printers), ([organization, printers]) => {
      const label = organization === null ? "Personal" : `Organization · ${organization}`;
      return html`<div class="printers-editor-flow"><strong>${label}</strong><ul class="printers-editor-list" aria-label=${label}>
        ${repeat(
          printers,
          (printer) => printer.id,
          (printer) => html`<li>
          ${
            printer.already_added
              ? row(printer.name, "Already added")
              : html`<label class="printers-editor-row"><input class="printers-editor-check" type="checkbox" .checked=${selected.has(printer)}
            ?disabled=${busy} @change=${(event: Event) => {
              const selected = checked(event);
              update((current) => {
                if (current.kind !== "select") return current;
                const next = new Set(current.selected);
                if (selected) next.add(printer);
                else next.delete(printer);
                return { kind: "select", selected: next };
              });
            }}><span>${printer.name}<small class="printers-editor-small">${summary(printer)}</small></span></label>`
          }
        </li>`,
        )}
      </ul></div>`;
    })}
    <div class="printers-editor-actions">
      ${button("Cancel", close, busy)}
      ${button("Select all available", () => update({ kind: "select", selected: new Set(available) }), busy || !available.length)}
      ${button(busy ? "Testing…" : "Test selected", () => test(chosen), busy || !chosen.length, "primary")}
    </div>`;
}

function tested(checks: Checks, options: Options) {
  const { target, busy, update, test, revise } = options;
  const { reviewed, passed, ambiguous } = matches(checks, target);
  const failed = Array.from(reviewed).filter(([, { status }]) => status === "offline" || status === "unavailable");
  const text = target
    ? `${passed.length ? "Verified match" : "No match"} for ${target.name}.`
    : `${passed.length} of ${count(reviewed.size)} passed. Only printers that pass can be added.`;
  return html`${step("tested", text)}
    ${Array.from(reviewed, ([printer, check]) =>
      row(
        printer.name,
        `${outcomes[check.status]} · ${printer.organization_id ? `Organization · ${printer.organization_id}` : "Personal"}`,
        check.status === "passed" && check.local ? `Link to ${check.local.name}` : undefined,
      ),
    )}
    ${ambiguous ? html`<p class="printers-editor-hint">Multiple printers match the same shared printer. Go back and test one at a time.</p>` : nothing}
    ${failed.length ? html`<p class="printers-editor-hint">Check that the printers are on and online in Prusa Connect, then retry. Nothing has been added yet.</p>` : nothing}
    <div class="printers-editor-actions">
      ${button("Back", () => revise(checks), busy)}
      ${
        failed.length
          ? button(
              busy ? "Testing…" : `Retry failed check${failed.length === 1 ? "" : "s"}`,
              () =>
                test(
                  failed.map(([printer]) => printer),
                  checks,
                ),
              busy,
            )
          : nothing
      }
      ${
        passed.length && !ambiguous
          ? button(
              `Continue with ${count(passed.length)}`,
              () => update({ kind: "names", checks, passed, drafts: passed.map(draft) }),
              busy,
              "primary",
            )
          : nothing
      }
    </div>`;
}

function names(review: Extract<Review, { kind: "names" }>, { id, setup, update }: Options) {
  const { passed, drafts, checks } = review;
  const printers = passed.flatMap((printer, index) => {
    const item = drafts[index];
    const ready = item && enrollment(printer, item);
    return ready ? [ready] : [];
  });
  const canReview = printers.length === passed.length;
  const edit = (index: number, change: (item: PrinterDraft) => PrinterDraft) =>
    update((current) =>
      current.kind === "names"
        ? { ...current, drafts: current.drafts.map((item, at) => (at === index ? change(item) : item)) }
        : current,
    );
  return html`<form class="printers-editor-flow" @submit=${(event: Event) => {
    if (formOf(event)?.reportValidity() && canReview) update({ ...review, kind: "confirm", printers });
  }}>
    ${step(
      "names",
      setup
        ? `Set up ${count(passed.length)} for your profile. Use separate names and locations for any workshop connections.`
        : `Choose private names and locations for ${count(passed.length)}.`,
    )}
    ${passed.map((printer, index) => {
      const item = drafts[index];
      return item
        ? printerFields(`${id}-${index}`, printer, item, setup?.models, (change) => edit(index, change))
        : nothing;
    })}
    <div class="printers-editor-actions">${button("Back", () => update({ kind: "tested", checks }))}
      <button type="submit" class="printers-editor-button" ?disabled=${!canReview}>Review</button>
    </div>
  </form>`;
}

function confirmedPrinter(item: Receipt, account: Connection, passed: Passed | undefined, added: boolean) {
  return row(
    item.name,
    `${item.location ?? "No location"} · Through ${account.name}${item.organization_id ? ` · Organization · ${item.organization_id}` : ""}`,
    setupSummary(item, passed, added),
  );
}

function setupSummary({ workshop, privateCamera }: Receipt, passed: Passed | undefined, added: boolean) {
  if (workshop)
    return [`Workshop PrusaLink: ${workshop.name}`, workshop.location, workshop.camera && "Shared camera"]
      .filter(Boolean)
      .join(" · ");
  const link = passed?.local ? `${added ? "Linked to" : "Link to"} ${passed.local.name}` : null;
  return [link, privateCamera && "Private Buddy3D camera"].filter(Boolean).join(" · ");
}

function confirmation(
  review: Extract<Review, { kind: "confirm" | "added" }>,
  { account, target, busy, route, update, enroll, close }: Options,
) {
  const { passed, checks } = review;
  const saved = review.kind === "added";
  const printers = saved ? review.printers : review.printers.map(receipt);
  const shared = printers.filter(({ workshop }) => workshop).length;
  const { action, prompt, done, pending, linked } = wording(passed, shared);
  const skipped = Array.from(matches(checks, target).reviewed).filter(([, check]) => check.status !== "passed");
  return html`${step(saved ? "added" : "confirm", saved ? done : prompt)}
    ${printers.map((item, index) => confirmedPrinter(item, account, passed[index], saved))}
    ${skipped.length ? html`<strong>Not added</strong>` : nothing}
    ${skipped.map(([printer, check]) => row(printer.name, skippedReason(check.status)))}
    ${
      saved
        ? html`<a class="printers-editor-button" href=${route} @click=${(event: MouseEvent) => {
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              close();
            }
          }}>Done</a>`
        : html`
      <p class="printers-editor-hint">${sharingHint(account.name, shared, linked)}</p>
      <div class="printers-editor-actions">${button("Back", () => update({ kind: "names", checks, passed, drafts: review.drafts }), busy)}
        ${button(busy ? pending : action, () => enroll(review.printers), busy, "primary")}
      </div>`
    }`;
}

function sharingHint(account: string, shared: number, linked: boolean) {
  if (shared)
    return "Prism3D verifies that both connections identify the same printer before sharing local status, jobs and any shared camera. Your Prusa Connect account and private cameras stay private.";
  if (linked)
    return "Each linked printer keeps one card. The existing workshop setup stays unchanged. Your Prusa account and private cameras stay private. Linking creates no new history.";
  return `Only you see these printers through your connection. No other printers on ${account} will be added.`;
}

export function reviewPrinters(review: Review, options: Options) {
  if (review.kind === "select") return selection(review, options);
  if (review.kind === "tested") return tested(review.checks, options);
  return review.kind === "names" ? names(review, options) : confirmation(review, options);
}
