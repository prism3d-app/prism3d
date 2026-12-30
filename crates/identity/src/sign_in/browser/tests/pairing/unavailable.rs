use super::*;

#[tokio::test]
async fn a_personal_provider_session_without_a_passkey_can_review_and_deny_but_not_approve() {
    let mut world = Workshop::start().await;
    let providers = crate::read_providers(
        "[providers.test]\npreset='github'\nclient_id='fixture'\nclient_secret_env='FIXTURE'",
        &crate::Secrets {
            env: &|_| Some("fixture".into()),
            file: &|_| unreachable!(),
        },
    )
    .unwrap();
    world.host.providers = providers.into();
    let provider = &world.host.providers[0];
    let link = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("profile_sign_ins")
        .columns([
            "issuer",
            "subject",
            "profile_id",
            "provider_name",
            "link_id",
        ])
        .values_panic([
            provider.issuer().into(),
            "fixture".into(),
            PROFILE.into(),
            "Fixture".into(),
            link.into(),
        ])
        .take();
    query_pool!(&world.host.pool, insert, query_with, execute).unwrap();
    remove_key(&world.host.pool, PASSKEY).await;
    let session = world
        .issue_for(
            Mode::Personal,
            Duration::zero(),
            PROFILE,
            Way::Linked {
                provider: provider.id,
                link,
            },
        )
        .await;
    let owner = headers(Some(&session));
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let review = personal.review(&start.code).await.unwrap();
    assert!(review.options().is_none());
    personal.deny(&review).await.unwrap();
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Denied
    );
}

#[tokio::test]
async fn even_a_secure_address_without_a_relying_party_offers_no_confirmation() {
    let mut world = Workshop::start().await;
    world.host.public_url = "https://127.0.0.1".into();
    let mut guest = headers(None);
    guest.insert(header::ORIGIN, world.host.public_url.parse().unwrap());
    let mut owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    owner.insert(header::ORIGIN, world.host.public_url.parse().unwrap());
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let review = personal.review(&start.code).await.unwrap();
    assert!(review.options().is_none());
    personal.deny(&review).await.unwrap();
}
