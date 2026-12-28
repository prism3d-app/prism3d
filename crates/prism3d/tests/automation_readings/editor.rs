//! An editor can save a disabled automation, not change recording policy.
use super::*;
use prism3d_contracts::{
    automations_v1::{
        Binding, Metric, Mode, Operation, Place, Resource, Rule,
        editor::{Catalog, Choice, Choices, Draft, Reading, Reply, Request},
    },
    host::automation_access_v1::AdminHold,
};

struct Installed;

impl Catalog for Installed {
    fn choices<'a>(&'a self, _: &'a AdminHold) -> Operation<'a, Choices> {
        Box::pin(async {
            Ok(Choices {
                readings: vec![Choice {
                    label: "Bench meter".into(),
                    value: Reading {
                        resource: Resource::Location(Place(id(4))),
                        binding: Binding(id(5)),
                        metric: Metric::Watts,
                    },
                    problem: None,
                }],
                destinations: vec![Choice {
                    label: "Workshop alerts".into(),
                    value: rule(0).notify,
                    problem: None,
                }],
                ..Choices::default()
            })
        })
    }
}

#[tokio::test]
async fn only_explicit_registration_for_the_saved_id_permits_preview_and_enable() {
    let mut w = Workshop::new().await;
    let owner = w.open().await;
    let new = RuleId(id(99));
    let draft = |id, expected| Draft {
        id,
        expected,
        name: "High power".into(),
        rule: Rule {
            mode: Mode::Disabled,
            ..rule(0)
        },
    };
    let submit = |request| owner.editor(&w.admin, &Installed, request);
    assert!(matches!(
        submit(Request::Validate(draft(new, None))).await,
        Ok(Reply::Valid)
    ));
    assert!(matches!(
        submit(Request::Preview(draft(new, None))).await,
        Ok(Reply::PreviewUnavailable)
    ));
    assert!(matches!(
        submit(Request::Save(draft(new, None))).await,
        Ok(Reply::Changed)
    ));
    drop(owner);

    let owner = w.open().await;
    let saved = owner.list(&w.admin).await.unwrap()[0];
    assert_eq!(saved.id, new);
    assert_eq!(saved.rule.mode, Mode::Disabled);
    let enable = || Request::SetMode {
        id: new,
        expected: saved.revision,
        mode: Mode::Enabled,
    };
    assert!(matches!(
        owner.editor(&w.admin, &Installed, enable()).await,
        Err(Error::Dependency(Problem::Missing))
    ));
    let mut linked = consumer();
    linked.requirements = vec![saved.rule.required_capture(new).unwrap()];
    w.producer = w
        .recorder
        .lock()
        .await
        .register(scope().series, vec![linked], Phase::Idle, at(0))
        .await
        .unwrap();
    w.sample(1, Some(60.)).await;
    let submit = |request| owner.editor(&w.admin, &Installed, request);
    assert!(matches!(
        submit(Request::Preview(draft(RULE, None))).await,
        Ok(Reply::PreviewUnavailable)
    ));
    let preview = submit(Request::Preview(draft(new, Some(saved.revision))))
        .await
        .unwrap();
    let Reply::Preview(page) = preview else {
        panic!("missing authorized preview")
    };
    assert_eq!(page[0].decision, Decision::Notify);
    assert_eq!(owner.history(&w.admin, new).await.unwrap(), []);
    assert_eq!(w.sent(), []);
    assert!(matches!(submit(enable()).await, Ok(Reply::Changed)));
    drop(owner);
    w.sample(2, Some(70.)).await;
    let worker = w.open().await;
    worker.reconcile().await.unwrap();
    assert_eq!(w.sent().iter().map(|f| f.at).collect::<Vec<_>>(), [at(2)]);
}
