use std::cell::Cell;
use std::future::{pending, ready};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures::StreamExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

use super::*;

#[path = "../../../../../../../crates/prism3d/tests/camera/h264.rs"]
mod h264;

#[test]
fn the_public_origin_not_the_host_header_authorizes_browser_requests() {
    let public = "https://workshop.example";
    let mut headers = HeaderMap::new();
    headers.insert(header::HOST, "elsewhere.example".parse().unwrap());
    assert!(same_origin(&headers, public, false).is_ok());
    assert!(same_origin(&headers, public, true).is_err());
    for origin in [
        "https://elsewhere.example",
        "http://workshop.example",
        "null",
    ] {
        headers.insert(header::ORIGIN, origin.parse().unwrap());
        assert!(same_origin(&headers, public, true).is_err());
        assert!(same_origin(&headers, public, false).is_err());
    }
    headers.insert(header::ORIGIN, public.parse().unwrap());
    headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
    assert!(same_origin(&headers, public, true).is_ok());
    headers.append(header::ORIGIN, public.parse().unwrap());
    assert!(same_origin(&headers, public, true).is_err());
    headers.remove(header::ORIGIN);
    for site in ["same-site", "cross-site"] {
        headers.insert("sec-fetch-site", site.parse().unwrap());
        assert!(same_origin(&headers, public, false).is_err());
    }
}

#[test]
fn neither_another_binding_nor_a_shared_camera_can_supply_cached_frames() {
    let salt = Uuid::new_v4();
    let id = Uuid::new_v4();
    let url = Url::parse("rtsp://127.0.0.1/live").unwrap();
    let key = |id, url| Source::Buddy { id, url }.key(salt);
    let original = key(id, url.clone());
    assert_ne!(original, key(Uuid::new_v4(), url.clone()));
    assert_ne!(
        original,
        key(id, Url::parse("rtsp://127.0.0.2/live").unwrap())
    );
    assert_ne!(
        original,
        Source::Entered(url, crate::printers::camera::Kind::Rtsp).key(salt)
    );
}

#[tokio::test(start_paused = true)]
async fn a_blocked_socket_cannot_delay_revocation_or_switch_targets() {
    let url = Url::parse("rtsp://127.0.0.1/live").unwrap();
    for revoked in [true, false] {
        let checks = Cell::new(0);
        let check = || {
            checks.set(checks.get() + 1);
            ready(match checks.get() {
                1 | 2 => Ok(url.clone()),
                _ if revoked => Err(ApiError::Status(StatusCode::UNAUTHORIZED)),
                _ => Ok(Url::parse("rtsp://127.0.0.2/live").unwrap()),
            })
        };
        let start = Instant::now();
        let (mut blocked, _reader) = tokio::io::duplex(1);
        let watch = while_current(&url, check, async {
            blocked.write_all(&[1, 2]).await.unwrap();
            panic!("a blocked write should never finish");
        });
        timeout(3 * RECHECK, watch).await.unwrap();
        assert!(start.elapsed() >= 2 * RECHECK);
    }
}

#[tokio::test(start_paused = true)]
async fn a_stalled_post_upgrade_check_never_opens_the_camera() {
    let url = Url::parse("rtsp://127.0.0.1/live").unwrap();
    let start = Instant::now();
    let watch = while_current(&url, pending, async { panic!("unauthorized relay") });
    timeout(2 * RECHECK, watch).await.unwrap();
    assert!(start.elapsed() >= RECHECK);
}

#[tokio::test]
async fn an_unreachable_camera_returns_only_the_shared_failure_code() {
    let unused = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("rtsp://{}/live", unused.local_addr().unwrap())).unwrap();
    drop(unused);
    let cameras = Cameras::new(Duration::ZERO);
    let response = capture(&cameras, Uuid::new_v4(), || ready(Ok(url.clone())))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(bytes.as_ref(), br#"{"error":"unreachable"}"#);
}

/// An RTSP request line's method, address and version.
fn request_line(line: &str) -> Vec<&str> {
    line.split(' ').collect()
}

/// One anonymous RTSP session, with no second connection for snapshots.
async fn live(listener: TcpListener, permits: Arc<Semaphore>) {
    let url = format!("rtsp://{}/live", listener.local_addr().unwrap());
    let (stream, _) = listener.accept().await.unwrap();
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    let frames = h264::frames();
    let session = "Session: 5052;timeout=60".to_string();
    for (method, address) in [
        ("DESCRIBE", url.clone()),
        ("SETUP", format!("{url}/trackID=0")),
        ("PLAY", url.clone()),
    ] {
        let request = lines.next_line().await.unwrap().unwrap();
        assert_eq!(request_line(&request), [method, &address, "RTSP/1.0"]);
        let mut cseq = None;
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.is_empty() {
                break;
            }
            let (name, value) = line.split_once(':').unwrap();
            assert!(!name.eq_ignore_ascii_case("authorization"));
            if name.eq_ignore_ascii_case("cseq") {
                cseq = Some(value.trim().to_owned());
            }
        }
        let (headers, body) = match method {
            "DESCRIBE" => (
                vec![
                    "Content-Type: application/sdp".to_string(),
                    format!("Content-Base: {url}/"),
                ],
                h264::sdp(&frames),
            ),
            "SETUP" => (
                vec![
                    "Transport: RTP/AVP/TCP;unicast;interleaved=0-1".to_string(),
                    session.clone(),
                ],
                String::new(),
            ),
            _ => (
                vec![
                    session.clone(),
                    format!("RTP-Info: url={url}/trackID=0;seq=1;rtptime=0"),
                ],
                String::new(),
            ),
        };
        writer
            .write_all(&h264::reply(&cseq.unwrap(), "200 OK", &headers, &body))
            .await
            .unwrap();
    }
    tokio::select! {
        () = stream_clip(&mut writer, &frames, &permits) => {},
        last = lines.next_line() => assert!(last.unwrap().is_none_or(|line| request_line(&line)[0] == "TEARDOWN")),
    }
}

// A late viewer may need a new key frame after the cached one expires.
async fn stream_clip(
    writer: &mut tokio::net::tcp::OwnedWriteHalf,
    frames: &[Vec<Vec<u8>>],
    permits: &Semaphore,
) {
    let mut sequence = 1;
    // Join mid-stream once, but keep both key frames on subsequent loops.
    for (index, frame) in frames.iter().cycle().skip(1).enumerate() {
        permits.acquire().await.unwrap().forget();
        let packets = h264::packets(frame, &mut sequence, (index as u32).wrapping_mul(9000));
        if writer.write_all(&packets).await.is_err() {
            break;
        }
    }
}

const ORIGIN: &str = "https://workshop.example";

struct Target {
    camera: Uuid,
    url: Url,
    allowed: AtomicBool,
}

impl BuddyTargets for Target {
    fn current<'a>(
        &'a self,
        _: &'a HeaderMap,
        _: Uuid,
        camera: Uuid,
    ) -> Pin<Box<dyn Future<Output = ApiResult<Url>> + Send + 'a>> {
        Box::pin(ready(
            (self.camera == camera && self.allowed.load(Ordering::SeqCst))
                .then(|| self.url.clone())
                .ok_or(ApiError::Status(StatusCode::NOT_FOUND)),
        ))
    }
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn websocket(base: &str, query: &str) -> Socket {
    let address = format!("{}/stream{query}", base.replacen("http:", "ws:", 1));
    let mut request = address.into_client_request().unwrap();
    request
        .headers_mut()
        .insert(header::ORIGIN, ORIGIN.parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

async fn reject_changed_snapshot(cameras: &Cameras, id: Uuid, url: &Url, revoked: bool) {
    let first = Cell::new(true);
    let result = capture(cameras, id, || {
        ready(if first.replace(false) {
            Ok(url.clone())
        } else if revoked {
            Err(ApiError::Status(StatusCode::FORBIDDEN))
        } else {
            Ok(Url::parse("rtsp://127.0.0.2/live").unwrap())
        })
    })
    .await;
    let expected = if revoked {
        StatusCode::FORBIDDEN
    } else {
        StatusCode::NOT_FOUND
    };
    assert!(matches!(result, Err(ApiError::Status(status)) if status == expected));
}

async fn first_fragment(socket: &mut Socket) {
    let codec = read_message(socket).await;
    let Message::Text(codec) = codec else {
        panic!("expected the codec first");
    };
    let codec: serde_json::Value = serde_json::from_str(&codec).unwrap();
    assert_eq!(
        codec,
        serde_json::json!({"codec": "avc1.42C00A", "width": 64, "height": 48})
    );
    let init = read_message(socket).await;
    assert!(matches!(init, Message::Binary(data) if &data[4..8] == b"ftyp"));
    let Message::Binary(first) = read_message(socket).await else {
        panic!("expected a video fragment");
    };
    assert_eq!(&first[4..8], b"moof");
    let frames = h264::frames();
    let next_idr = frames[1..]
        .iter()
        .flatten()
        .find(|nal| nal[0] & 0x1f == 5)
        .unwrap();
    assert!(first.ends_with(next_idr));
}

#[tokio::test]
async fn a_private_socket_and_snapshot_share_one_live_feed_until_access_ends() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("rtsp://{}/live", listener.local_addr().unwrap())).unwrap();
    // Starting at frame 1, the sixth timestamp completes the first key frame.
    let permits = Arc::new(Semaphore::new(6));
    let camera = tokio::spawn(live(listener, permits.clone()));
    let cameras = Cameras::new(Duration::from_secs(60));
    let id = Uuid::new_v4();
    let target = Arc::new(Target {
        camera: id,
        url: url.clone(),
        allowed: AtomicBool::new(true),
    });
    let app = routes(cameras.clone(), ORIGIN.into(), target.clone());
    let (origin, server) = crate::startup_tests::listener(app).await;
    let base = format!(
        "{origin}/api/printers/prusa-connect/{}/camera/{id}",
        Uuid::new_v4()
    );
    let started = Instant::now();
    let mut socket = websocket(&base, "").await;
    first_fragment(&mut socket).await;
    let response = reqwest::get(format!("{base}/snapshot")).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "image/jpeg");
    assert_eq!(response.headers()["cache-control"], "no-store");
    assert_eq!(
        response.headers()["cross-origin-resource-policy"],
        "same-origin"
    );
    let bytes = response.bytes().await.unwrap();
    assert!(bytes.starts_with(b"\xff\xd8\xff"));

    let mut limited = websocket(&base, "?fps=2").await;
    expect_jpeg(&mut limited).await;
    // Drain every authorized fragment and its sampled JPEG before advancing
    // by one key-frame interval. Cross the end of the ten-frame clip.
    for _ in 0..2 {
        permits.add_permits(5);
        for _ in 0..5 {
            assert!(
                matches!(read_message(&mut socket).await, Message::Binary(data) if &data[4..8] == b"moof")
            );
        }
        expect_jpeg(&mut limited).await;
    }

    reject_changed_snapshot(&cameras, id, &url, true).await;
    reject_changed_snapshot(&cameras, id, &url, false).await;

    // Both readers must stop on the next piece, before the 5s idle check.
    target.allowed.store(false, Ordering::SeqCst);
    permits.add_permits(5);
    timeout(Duration::from_secs(2), async {
        for viewer in [&mut socket, &mut limited] {
            use tokio_tungstenite::tungstenite::{Error, error::ProtocolError};
            assert!(
                matches!(
                    viewer.next().await,
                    None | Some(Ok(Message::Close(_)))
                        | Some(Err(Error::Protocol(
                            ProtocolError::ResetWithoutClosingHandshake
                        )))
                ),
                "received media or an unexpected error after revocation"
            );
        }
        camera.await.unwrap();
    })
    .await
    .expect("revoked socket and RTSP feed closed without lingering");
    assert!(started.elapsed() < RECHECK);
    server.abort();
}

async fn expect_jpeg(socket: &mut Socket) {
    let picture = read_message(socket).await;
    assert!(matches!(picture, Message::Binary(data) if data.starts_with(b"\xff\xd8\xff")));
}

async fn read_message(socket: &mut Socket) -> Message {
    timeout(Duration::from_secs(5), socket.next())
        .await
        .expect("timed out waiting for a Buddy3D message")
        .expect("Buddy3D socket closed")
        .expect("read Buddy3D message")
}
