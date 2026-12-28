use base64::{Engine, engine::general_purpose::STANDARD};
use jpeg_encoder::{ColorType, Encoder};

use super::*;

fn jpeg(width: u16, height: u16, color: ColorType) -> Vec<u8> {
    let channels = match color {
        ColorType::Luma => 1,
        ColorType::Rgb => 3,
        ColorType::Cmyk => 4,
        _ => panic!("not a fixture format"),
    };
    let pixels = vec![92; usize::from(width) * usize::from(height) * channels];
    let mut bytes = Vec::new();
    let mut encoder = Encoder::new(&mut bytes, 85);
    encoder
        .add_app_segment(1, b"EXIF fixture metadata".to_vec())
        .unwrap();
    encoder.encode(&pixels, width, height, color).unwrap();
    bytes
}

fn accepted(size: usize) -> Response {
    // The upstream upload acknowledgement has these fields; the file URL is
    // provider-generated and must never be followed or given to the caller.
    Json(json!({"event":"message","topic":"fixture","id":"fake-123",
        "attachment":{"name":"attachment.jpg", "type":"image/jpeg", "size":size,
            "expires":1_800_010_800_u64,"url":"https://provider.invalid/file/opaque.jpg"}
    }))
    .into_response()
}

fn assert_upload(call: &Request, text: &str) -> usize {
    let (uri, bytes) = call.jpeg.as_ref().expect("one native PUT");
    assert_eq!(uri, "/fixture");
    assert_eq!(call.headers[header::CONTENT_TYPE], "image/jpeg");
    assert_eq!(call.headers["x-filename"], "attachment.jpg");
    assert!(!call.headers.contains_key("x-attach"));
    assert!(!call.headers.contains_key("attach"));
    // ntfy's Go MIME decoder ignores whitespace between successive encoded
    // words. Check independently that each word respects the RFC byte limit.
    let message: String = call.headers["x-message"]
        .to_str()
        .unwrap()
        .split(' ')
        .map(|word| {
            assert!(word.len() <= 75);
            let encoded = word.strip_prefix("=?UTF-8?B?").unwrap();
            let raw = STANDARD
                .decode(encoded.strip_suffix("?=").unwrap())
                .unwrap();
            String::from_utf8(raw).unwrap()
        })
        .collect();
    assert_eq!(message, text);
    let mut decoder = jpeg_decoder::Decoder::new(bytes.as_ref());
    let pixels = decoder.decode().unwrap();
    assert!(!pixels.is_empty());
    let info = decoder.info().unwrap();
    assert_eq!((info.width, info.height), (16, 16));
    assert!(!bytes.windows(4).any(|window| window == b"EXIF"));
    assert!(!bytes.windows(4).any(|window| window == b"tail"));
    assert_eq!(
        call.headers[header::CONTENT_LENGTH],
        bytes.len().to_string()
    );
    bytes.len()
}

#[tokio::test]
async fn photo_choices_reveal_only_exact_enabled_hosted_destinations_to_machines() {
    let fixture = Fixture::start().await;
    let hosted = fixture.target_at("https://ntfy.sh", None).await;
    let _custom = fixture.target_at("https://notifier.invalid", None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    assert_eq!(host.photo_destinations(&grant).await, Ok(vec![hosted]));
    let (_, foreign) = fixture.register(Caller::Machines);
    assert_eq!(
        host.photo_destinations(&foreign).await,
        Err(Error::Forbidden)
    );
    let (storage, storage_grant) = fixture.register(Caller::Storage);
    assert_eq!(
        storage.photo_destinations(&storage_grant).await,
        Err(Error::Forbidden)
    );
    let mut tx = fixture.db.pool.begin_fence().await.unwrap();
    assert!(
        store::change(
            &mut tx,
            hosted.id.into(),
            hosted.revision.into(),
            Some(false)
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    assert_eq!(host.photo_destinations(&grant).await, Ok(Vec::new()));
}

#[tokio::test]
async fn native_upload_delivers_unicode_text_once_and_reconciles_as_v1_text() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(Some("fixture-token")).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let action = Uuid::new_v4().into();
    let mut jpeg = jpeg(16, 16, ColorType::Rgb);
    jpeg.extend_from_slice(b"tail");
    let message = format!("{}\n{}x", "🚀".repeat(1000), "é".repeat(47));
    let (result, ()) = tokio::join!(
        host.deliver_with_photo(
            &grant,
            action,
            destination,
            &message,
            Photo::OptedInJpeg(&jpeg)
        ),
        async {
            let call = fixture.receive().await;
            let size = assert_upload(&call, &message);
            assert_eq!(call.headers[header::AUTHORIZATION], "Bearer fixture-token");
            assert_eq!(
                host.deliver(&grant, action, destination, Content::Printer("Other text"))
                    .await,
                Ok(Receipt::Uncertain)
            );
            call.reply.send(accepted(size)).unwrap();
        }
    );
    assert_eq!(result, Ok(Receipt::Delivered));
    assert_eq!(
        host.receipt(&grant, action, destination).await,
        Ok(Some(Receipt::Delivered))
    );

    let text_action = Uuid::new_v4().into();
    let (result, ()) = tokio::join!(
        host.deliver(
            &grant,
            text_action,
            destination,
            Content::Printer("Text first")
        ),
        async {
            let call = fixture.receive().await;
            assert_eq!(call.body["message"], "Text first");
            call.reply.send(ack()).unwrap();
        }
    );
    assert_eq!(result, Ok(Receipt::Delivered));
    assert_eq!(
        host.deliver_with_photo(
            &grant,
            text_action,
            destination,
            &message,
            Photo::OptedInJpeg(&jpeg)
        )
        .await,
        Ok(Receipt::Delivered)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn invalid_missing_disabled_and_unsupported_photos_keep_original_text() {
    let mut fixture = Fixture::start().await;
    let supported = fixture.target(None).await;
    let custom_origin = fixture.endpoint.replace("127.0.0.1", "localhost");
    let unsupported = fixture.target_at(&custom_origin, None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let valid = jpeg(16, 16, ColorType::Luma);
    let wide = jpeg(1921, 16, ColorType::Rgb);
    let tall = jpeg(16, 1921, ColorType::Rgb);
    let cmyk = jpeg(16, 16, ColorType::Cmyk);
    let mut oversized = valid.clone();
    oversized.resize(2_097_153, 0);
    for (destination, photo, text) in [
        (supported, Photo::Off, "Off"),
        (supported, Photo::Unavailable, "Unavailable"),
        (supported, Photo::OptedInJpeg(b"\x89PNG\r\n\x1a\n"), "PNG"),
        (
            supported,
            Photo::OptedInJpeg(&valid[..valid.len() - 10]),
            "Truncated",
        ),
        (supported, Photo::OptedInJpeg(&wide), "Too wide"),
        (supported, Photo::OptedInJpeg(&tall), "Too tall"),
        (supported, Photo::OptedInJpeg(&oversized), "Too many bytes"),
        (supported, Photo::OptedInJpeg(&cmyk), "Unsupported JPEG"),
        (supported, Photo::OptedInJpeg(&valid), " literal \\n "),
        (unsupported, Photo::OptedInJpeg(&valid), "Unknown expiry"),
    ] {
        let (result, ()) = tokio::join!(
            host.deliver_with_photo(&grant, Uuid::new_v4().into(), destination, text, photo),
            async {
                let call = fixture.receive().await;
                assert!(call.jpeg.is_none());
                assert_eq!(call.headers[header::CONTENT_TYPE], "application/json");
                assert!(!call.headers.contains_key("x-filename"));
                assert!(!call.headers.contains_key("x-message"));
                assert_eq!(call.body, json!({"topic":"fixture","message":text}));
                call.reply.send(ack()).unwrap();
            }
        );
        assert_eq!(result, Ok(Receipt::Delivered));
        assert!(fixture.calls.is_empty());
    }
}

#[tokio::test]
async fn attachment_requires_machines_binding_and_valid_text() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let (_, foreign) = fixture.register(Caller::Machines);
    let (storage, storage_grant) = fixture.register(Caller::Storage);
    let jpeg = jpeg(16, 16, ColorType::Luma);
    let action = Uuid::new_v4().into();
    for (port, supplied) in [
        (&host, &foreign),
        (&host, &storage_grant),
        (&storage, &storage_grant),
    ] {
        assert_eq!(
            port.deliver_with_photo(
                supplied,
                action,
                destination,
                "Authorized?",
                Photo::OptedInJpeg(&jpeg)
            )
            .await,
            Err(Error::Forbidden)
        );
    }
    assert_eq!(
        host.deliver_with_photo(
            &grant,
            action,
            destination,
            "x\0y",
            Photo::OptedInJpeg(&jpeg)
        )
        .await,
        Err(Error::Invalid)
    );
    assert_eq!(host.receipt(&grant, action, destination).await, Ok(None));
    assert_eq!(
        storage.receipt(&storage_grant, action, destination).await,
        Ok(None)
    );
    assert!(fixture.calls.try_recv().is_err());
}

async fn set_enabled(pool: &Pool, destination: Destination, enabled: bool) -> Destination {
    let mut tx = pool.begin_fence().await.unwrap();
    assert!(
        store::change(
            &mut tx,
            destination.id.into(),
            destination.revision.into(),
            Some(enabled),
        )
        .await
        .unwrap()
    );
    let row = store::list(&mut tx).await.unwrap().remove(0);
    tx.commit().await.unwrap();
    Destination {
        id: row.id.into(),
        revision: row.revision.into(),
    }
}

#[tokio::test]
async fn interrupted_upload_allows_disable_and_cannot_send_after_restart_or_relink() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let jpeg = jpeg(16, 16, ColorType::Luma);
    let action = Uuid::new_v4().into();
    let mut pending = host.deliver_with_photo(
        &grant,
        action,
        destination,
        "Finished",
        Photo::OptedInJpeg(&jpeg),
    );
    let waiting = tokio::select! {
        call = fixture.receive() => call,
        result = &mut pending => panic!("unexpected early delivery {result:?}"),
    };
    assert_upload(&waiting, "Finished");
    // A real Host write must commit while the fake provider waits to respond.
    let disabled = timeout(
        Duration::from_secs(3),
        set_enabled(&fixture.db.pool, destination, false),
    )
    .await
    .unwrap();
    drop(pending);
    drop(waiting);
    drop(host);

    let path = fixture.db.sqlite_path().unwrap_or_default();
    let reopened = Pool::connect(fixture.db.postgres_url(), &path)
        .await
        .unwrap();
    let (grant, access) = bind(Caller::Machines);
    let host = Delivery::new(reopened, access, Some(fixture.key.clone()), None);
    assert_eq!(
        host.receipt(&grant, action, destination).await,
        Ok(Some(Receipt::Uncertain))
    );
    assert_eq!(
        host.deliver_with_photo(
            &grant,
            action,
            destination,
            "Finished",
            Photo::OptedInJpeg(&jpeg)
        )
        .await,
        Ok(Receipt::Uncertain)
    );
    let send_new = |d| {
        host.deliver_with_photo(
            &grant,
            Uuid::new_v4().into(),
            d,
            "Finished",
            Photo::OptedInJpeg(&jpeg),
        )
    };
    assert_eq!(send_new(destination).await, Err(Error::Changed));
    assert_eq!(send_new(disabled).await, Err(Error::Disabled));
    let relinked = set_enabled(&fixture.db.pool, disabled, true).await;
    assert_eq!(host.destinations(&grant).await.unwrap(), [relinked]);
    assert_ne!(destination, relinked);
    assert_eq!(
        host.deliver(&grant, action, relinked, Content::Printer("Finished"))
            .await,
        Err(Error::Changed)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn rejected_or_ambiguous_upload_never_falls_back() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let jpeg = jpeg(16, 16, ColorType::Luma);
    for (response, expected) in [
        (StatusCode::BAD_REQUEST.into_response(), Receipt::Failed),
        (
            StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Receipt::Uncertain,
        ),
        (StatusCode::BAD_GATEWAY.into_response(), Receipt::Uncertain),
        (ack(), Receipt::Uncertain),
    ] {
        let action = Uuid::new_v4().into();
        let (result, ()) = tokio::join!(
            host.deliver_with_photo(
                &grant,
                action,
                destination,
                "Finished",
                Photo::OptedInJpeg(&jpeg)
            ),
            async {
                let call = fixture.receive().await;
                assert_upload(&call, "Finished");
                call.reply.send(response).unwrap();
            }
        );
        assert_eq!(result, Ok(expected));
        assert_eq!(
            host.deliver(&grant, action, destination, Content::Printer("Finished"))
                .await,
            Ok(expected)
        );
        assert!(fixture.calls.is_empty());
    }
}

#[tokio::test]
async fn full_ledger_refuses_new_uploads_without_discarding_existing_evidence() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    let jpeg = jpeg(16, 16, ColorType::Luma);
    let near_limit = sea_query::Query::update()
        .table("notification_ledger")
        .value("claimed", 32_767_i64)
        .take();
    prism3d_host_db::query_pool!(&fixture.db.pool, near_limit, query_with, execute).unwrap();
    let send = |action| {
        host.deliver_with_photo(
            &grant,
            action,
            destination,
            "Finished",
            Photo::OptedInJpeg(&jpeg),
        )
    };
    let last = Uuid::new_v4().into();
    let next = Uuid::new_v4().into();
    let (result, ()) = tokio::join!(send(last), async {
        let call = fixture.receive().await;
        let size = assert_upload(&call, "Finished");
        assert_eq!(send(next).await, Err(Error::LedgerFull));
        call.reply.send(accepted(size)).unwrap();
    });
    assert_eq!(result, Ok(Receipt::Delivered));
    assert_eq!(host.receipt(&grant, next, destination).await, Ok(None));
    assert_eq!(send(last).await, Ok(Receipt::Delivered));
    assert!(fixture.calls.is_empty());
}
