import { html, nothing } from "lit";
import type { Choices, Evaluation, Explanation, Failure, Rule, Run } from "../../contract";
import { action, card, condition, destination, freshness, row, title, units, warning, when } from "./views";

const skips = {
  ConditionFalse: "The trigger filter or threshold was not met.",
  Unknown: "No verified measurement was available.",
  Interrupted: "The reading interval was interrupted or not fresh.",
  Waiting: "Waiting for continuous evidence.",
  AlreadyEvaluated: "This interval was already checked.",
  AlreadyNotified: "Already notified for this interval.",
  Correction: "A correction cannot trigger a second delivery.",
};
const delivery = {
  Delivered: "Delivery confirmed",
  Failed: "Delivery failed",
  Uncertain: "Delivery uncertain · Check the destination before sending anything yourself.",
};
const conditions = {
  Passed: "Passed · The reading was above the threshold.",
  NotAbove: "Not above the threshold. Equality does not count.",
  Stale: "Too old at the trigger time.",
  Missing: "No reading at or before the trigger.",
  Estimated: "An estimate cannot verify this condition.",
  Unavailable: "The sensor reported an outage.",
};

function timestamp(value: string) {
  return html`<time datetime=${value}>${new Date(value).toLocaleString()}</time>`;
}

function fact(sample: Evaluation["fact"], unit: string) {
  const value = sample.evidence;
  const reading = typeof value === "object" && "Measured" in value;
  return html`${reading ? html`<data value=${value.Measured}>${value.Measured} ${unit}</data> · ` : nothing}
    ${typeof value === "object" && "Job" in value ? value.Job : nothing} ${timestamp(sample.at)}`;
}

function testResult(result: NonNullable<Evaluation["condition"]>, unit: string) {
  if (result === "Missing") return html`<span data-result="Missing">${conditions.Missing}</span>`;
  const detail = (key: keyof typeof conditions, sample: Evaluation["fact"]) =>
    html`<span data-result=${key}>${fact(sample, unit)} · ${conditions[key]}</span>`;
  if ("Passed" in result) return detail("Passed", result.Passed);
  if ("NotAbove" in result) return detail("NotAbove", result.NotAbove);
  if ("Stale" in result) return detail("Stale", result.Stale);
  if ("Estimated" in result) return detail("Estimated", result.Estimated);
  return detail("Unavailable", result.Unavailable);
}

function decision(evaluation: Evaluation, run?: Run) {
  if (evaluation.decision !== "Notify") return `Skipped · ${skips[evaluation.decision.Skip]}`;
  if (!run) return "Would notify";
  return run.delivery ? delivery[run.delivery.outcome] : "Triggered · No delivery result";
}

function evidence(choices: Choices, rule: Rule, evaluation: Evaluation, run?: Run) {
  const { trigger, condition: test } = rule;
  const unit = "Reading" in trigger ? units[trigger.Reading.metric] : "";
  const outcome = evaluation.decision === "Notify" ? "Notify" : evaluation.decision.Skip;
  return html`<div class="automations-page-stack" data-decision=${outcome} data-delivery=${run?.delivery?.outcome ?? nothing}>
    ${row("Trigger", html`${when(choices, trigger)} · ${fact(evaluation.fact, unit)}`)}
    ${evaluation.since ? html`<p>Continuous since ${timestamp(evaluation.since)}</p>` : nothing}
    ${
      test
        ? row(
            "Condition",
            html`${condition(choices, test)}
      ${evaluation.condition ? testResult(evaluation.condition, units[test.metric]) : "Not evaluated"}
      ${freshness}`,
          )
        : nothing
    }
    ${row(decision(evaluation, run), destination(choices, rule.notify)?.label ?? "Unavailable destination")}
  </div>`;
}

interface Simulation {
  readonly error: Failure | null;
  readonly answer: "Valid" | "PreviewUnavailable" | { Preview: Evaluation[] } | null;
  readonly preview: () => void;
  readonly edit: () => void;
  readonly save: () => void;
}

export function simulation(choices: Choices, rule: Rule, state: Simulation) {
  const { answer, error } = state;
  const edit = action("Edit", state.edit);
  if (answer === "Valid")
    return card(
      "Automation valid",
      html`
    <p>Trigger, access and destination checked. Nothing has been sent.</p>
    <div class="automations-page-actions">${action("Preview", state.preview, true)}${edit}</div>`,
      ["Before enabling", "Preview evaluates sample evidence. Saving and enabling are separate choices."],
    );
  const unavailable = answer === "PreviewUnavailable";
  const last = !unavailable && answer?.Preview.at(-1);
  function result() {
    if (error) return warning(error);
    if (unavailable)
      return html`<div role="status" data-state="unregistered">
      ${row("Preview unavailable", "No verified input is available for this automation yet, so there is nothing to simulate.")}
    </div>`;
    if (last) return evidence(choices, rule, last);
    return html`<p role="status">${answer ? "No recorded trigger to preview." : "Checking recent evidence…"}</p>`;
  }
  return card(
    "Preview only",
    html`${result()}
    <p>${
      unavailable
        ? "This is not a prediction. Nothing was sent, and saving does not start any recording."
        : "No message sent. No run, input progress or timer changed."
    }</p>
    <div class="automations-page-actions">${action("Save disabled", state.save, true, !answer)}${edit}</div>`,
  );
}

export function identity(item: Explanation) {
  if (item === "Restricted") return "Restricted";
  const { revision, evaluation } = item.Visible.run;
  return `${revision}:${evaluation.fact.id}:${evaluation.fact.revision}`;
}

export function historyList(items: Explanation[], select: (index: number, key: string) => void) {
  return card(
    "Run history",
    html`<p>${items.length ? "Recent decisions and delivery outcomes" : "No recent runs."}</p>
    ${items.map((item, index) => {
      const open = () => select(index, identity(item));
      if (item === "Restricted") return row("Restricted run", "Evidence unavailable", open, `run-${index}`);
      const { name, run } = item.Visible;
      return row(
        name || title(run.rule.trigger),
        html`${timestamp(run.evaluation.fact.at)} ${decision(run.evaluation, run)}`,
        open,
        `run-${index}`,
      );
    })}`,
    [
      "What is visible",
      "Only Admins with current access see recent evidence. Private payloads, credentials and addresses are hidden.",
    ],
  );
}

export function details(item: Explanation, choices: Choices, back: () => void) {
  const close = action("Back to history", back, true);
  if (item === "Restricted")
    return card(
      "Restricted run",
      html`<p role="alert" data-error="Restricted">You no longer have access to this evidence.</p>${close}`,
    );
  const { name, run } = item.Visible;
  return card(
    name || title(run.rule.trigger),
    html`<p>Evaluated ${timestamp(run.evaluated_at)} · Revision ${run.revision}</p>
    ${evidence(choices, run.rule, run.evaluation, run)}${close}`,
  );
}
