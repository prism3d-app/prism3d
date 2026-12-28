//! Request-local adapter. The release admits a caller and supplies only its
//! Rules and catalog ports. No worker, delivery or recovery handle is needed.

use axum::{Json, extract::rejection::JsonRejection, http::StatusCode};
use prism3d_contracts::{
    automations_v1::{
        Error, Mode, Problem, Revision, Rule, RuleId, Rules, Trigger,
        editor::{Catalog, Choice, Choices, Draft, Entry, Explanation, Reading, Reply, Request},
    },
    host::identity_v1::Caller,
};
use prism3d_http::{ApiError, ApiResult, unread_body};

use crate::{Automations, Prepared, Purpose, bounded, store::Journal};

// Bound the workshop-wide history to one page, not one page per rule.
const RECENT: usize = 64;

/// Adapt a bounded JSON POST at `editor` after Host request admission.
/// # Errors
/// Returns stable refusal codes, never upstream messages or rejected input.
pub async fn respond(
    rules: &dyn Rules,
    catalog: &dyn Catalog,
    caller: &Caller,
    body: Result<Json<Request>, JsonRejection>,
) -> ApiResult<Json<Reply>> {
    let Json(request) = body.map_err(unread_body)?;
    rules
        .editor(caller, catalog, request)
        .await
        .map(Json)
        .map_err(refusal)
}

fn refusal(error: Error) -> ApiError {
    let code = match error {
        Error::Forbidden => return ApiError::Status(StatusCode::FORBIDDEN),
        Error::Conflict => {
            return ApiError::CodedConflict {
                code: "Conflict",
                reason: "Review the current automation before making changes.",
            };
        }
        Error::Store => return ApiError::internal("automation editor", error),
        Error::Invalid => "Invalid",
        Error::Limit => "Limit",
        Error::Dependency(problem) => match problem {
            Problem::Revoked => "Revoked",
            Problem::Missing => "Missing",
            Problem::Gap => "Gap",
            Problem::CaptureDisabled => "CaptureDisabled",
            Problem::Insufficient => "Insufficient",
            Problem::JournalFull => "JournalFull",
            Problem::Unavailable => return ApiError::Unavailable("Automations unavailable."),
        },
    };
    ApiError::CodedRefusal {
        code,
        reason: "Check the selected automation and dependencies.",
    }
}

fn selected<T: PartialEq>(choices: &[Choice<T>], value: T) -> Result<(), Error> {
    let choice = choices
        .iter()
        .find(|c| c.value == value)
        .ok_or(Problem::Missing)?;
    match choice.problem {
        Some(problem) => Err(problem.into()),
        None => Ok(()),
    }
}

fn installed(choices: &Choices, rule: Rule) -> Result<(), Error> {
    match rule.trigger {
        Trigger::Job { machine, .. } => selected(&choices.jobs, machine)?,
        Trigger::DryingCompleted { place } => selected(&choices.drying, place)?,
        Trigger::Reading {
            resource,
            binding,
            metric,
            ..
        } => {
            selected(
                &choices.readings,
                Reading {
                    resource,
                    binding,
                    metric,
                },
            )?;
        }
    }
    if let Some(test) = rule.condition {
        selected(
            &choices.readings,
            Reading {
                resource: test.resource,
                binding: test.binding,
                metric: test.metric,
            },
        )?;
    }
    selected(&choices.destinations, rule.notify)
}

impl Automations {
    pub(super) async fn edit(
        &self,
        caller: &Caller,
        catalog: &dyn Catalog,
        request: Request,
    ) -> Result<Reply, Error> {
        match request {
            Request::List => bounded(self.entries(caller, catalog)).await,
            Request::History => bounded(self.recent(caller)).await,
            Request::Validate(draft) => {
                bounded(self.draft(caller, catalog, draft, Purpose::Inspect)).await?;
                Ok(Reply::Valid)
            }
            Request::Preview(draft) => bounded(self.simulate(caller, catalog, draft)).await,
            Request::Save(draft) => {
                let expected = draft.expected;
                let edit = bounded(self.draft(caller, catalog, draft, Purpose::Edit)).await?;
                self.commit_edit(edit, expected).await
            }
            Request::SetMode { id, expected, mode } => {
                let edit = bounded(self.change(caller, catalog, id, expected, mode)).await?;
                self.commit_edit(edit, Some(expected)).await
            }
            Request::Delete { id, expected } => {
                let mut edit =
                    bounded(self.change(caller, catalog, id, expected, Mode::Disabled)).await?;
                edit.row.deleted = true;
                edit.row.state.name.clear();
                edit.row.state.history.clear();
                self.commit_edit(edit, Some(expected)).await
            }
        }
    }

    async fn commit_edit(
        &self,
        mut edit: Prepared,
        expected: Option<Revision>,
    ) -> Result<Reply, Error> {
        self.store
            .commit(&mut edit.row, &[], Journal::Revision(expected))
            .await?;
        Ok(Reply::Changed)
    }

    async fn entries(&self, caller: &Caller, catalog: &dyn Catalog) -> Result<Reply, Error> {
        let (permission, admin) = self.admin(caller).await?;
        let _custody = self.custody()?;
        let choices = catalog.choices(&permission).await?;
        let mut rules = Vec::new();
        for row in self.store.list().await? {
            let status = row.state.status;
            match admin.visible(status.rule).await {
                Ok(()) => rules.push(Entry {
                    name: row.state.name,
                    status,
                }),
                // Host admission and catalog discovery already succeeded.
                // Hide denied references without losing unrelated controls.
                Err(Error::Forbidden | Error::Dependency(Problem::Missing | Problem::Revoked)) => {
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(Reply::List { choices, rules })
    }

    async fn recent(&self, caller: &Caller) -> Result<Reply, Error> {
        let (_permission, admin) = self.admin(caller).await?;
        let _custody = self.custody()?;
        let mut runs = Vec::new();
        for row in self.store.list().await? {
            for run in row.state.history {
                runs.push((row.state.status.rule, row.state.name.clone(), run));
            }
        }
        runs.sort_by_key(|(_, _, run)| std::cmp::Reverse(run.evaluated_at));
        let mut history = Vec::new();
        for (current, name, run) in runs.into_iter().take(RECENT) {
            // Never disclose even the display name without current access.
            let visible = async {
                admin.visible(current).await?;
                admin.visible(run.rule).await
            }
            .await;
            match visible {
                Ok(()) => history.push(Explanation::Visible {
                    name,
                    run: Box::new(run),
                }),
                Err(Error::Forbidden | Error::Dependency(Problem::Revoked)) => {
                    history.push(Explanation::Restricted);
                }
                Err(Error::Dependency(Problem::Missing)) => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(Reply::History(history))
    }

    async fn change(
        &self,
        caller: &Caller,
        catalog: &dyn Catalog,
        id: RuleId,
        expected: Revision,
        mode: Mode,
    ) -> Result<Prepared, Error> {
        // Do not make disabling one automation depend on visibility of
        // unrelated inputs. Prepare rechecks this revision under its fence.
        let status = {
            let (_permission, admin) = self.admin(caller).await?;
            let _custody = self.live_custody()?;
            let status = self.load(id).await?.state.status;
            admin.visible(status.rule).await?;
            status
        };
        let rule = Rule {
            mode,
            ..status.rule
        };
        let edit = self
            .prepare(caller, id, Some(expected), rule, Purpose::Edit)
            .await?;
        if mode == Mode::Enabled {
            installed(&catalog.choices(&edit._permission).await?, rule)?;
        }
        Ok(edit)
    }

    async fn draft(
        &self,
        caller: &Caller,
        catalog: &dyn Catalog,
        draft: Draft,
        purpose: Purpose,
    ) -> Result<Prepared, Error> {
        // Admit the caller before reporting validation errors. A submitted
        // mode must never cause live enablement checks during a disabled save.
        let disabled = Rule {
            mode: Mode::Disabled,
            ..draft.rule
        };
        let mut edit = self
            .prepare(caller, draft.id, draft.expected, disabled, purpose)
            .await?;
        draft.validate()?;
        installed(&catalog.choices(&edit._permission).await?, draft.rule)?;
        edit.row.state.name = draft.name.trim().to_owned();
        Ok(edit)
    }

    async fn simulate(
        &self,
        caller: &Caller,
        catalog: &dyn Catalog,
        draft: Draft,
    ) -> Result<Reply, Error> {
        let mut edit = self.draft(caller, catalog, draft, Purpose::Inspect).await?;
        let state = &mut edit.row.state;
        state.status.rule.mode = Mode::Enabled;
        let status = state.status;
        let inputs = match edit._admin.inputs(status).await {
            Err(Error::Dependency(Problem::Missing))
                if status.rule.required_capture(status.id).is_some() =>
            {
                // A new ID may not have a detector registration yet. No
                // sample and no prediction. Save rechecks the exact choices.
                return Ok(Reply::PreviewUnavailable);
            }
            result => result?,
        };
        let (trigger, condition) = inputs.preview(status).await?;
        // Simulate a fresh rule over the last verified page. Never rewind
        // a persisted revision or infer sustained time before this page.
        state.checkpoint = Some(trigger);
        state.condition = condition;
        state.enabled_at = chrono::DateTime::<chrono::Utc>::MIN_UTC;
        Ok(Reply::Preview(
            self.plan(&mut edit.row, &inputs).await?.evaluations,
        ))
    }
}
