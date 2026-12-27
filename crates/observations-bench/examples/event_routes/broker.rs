//! The only network endpoint is learned from this run's authenticated child.

use std::error::Error as _;
use std::fs;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use async_nats::jetstream::{self, consumer, context, stream};
use async_nats::{Client, ConnectOptions, Subscriber, client};
use futures_util::{FutureExt, StreamExt};
use thiserror::Error;
use tokio::runtime::Runtime;

use super::fixture::Record;

const LIVE: &str = "live.changed";
const FACT: &str = "facts.committed";
const READER: &str = "reader";
// Bound startup and each local round trip, not the whole benchmark.
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Error)]
pub(super) enum Error {
    #[error("nats-server process or files")]
    Io(#[from] std::io::Error),
    #[error("nats-server did not report one loopback port")]
    Port,
    #[error("NATS connection")]
    Connect(#[from] async_nats::ConnectError),
    #[error("NATS subscription")]
    Subscribe(#[from] client::SubscribeError),
    #[error("NATS disconnect")]
    Unsubscribe(#[from] async_nats::UnsubscribeError),
    #[error("NATS flush")]
    Flush(#[from] client::FlushError),
    #[error("NATS live notice")]
    Notice(#[from] client::PublishError),
    #[error("JetStream setup")]
    Setup(#[from] context::CreateStreamError),
    #[error("JetStream consumer")]
    Consumer(#[from] stream::ConsumerError),
    #[error("JetStream stream info")]
    Info(#[from] stream::InfoError),
    #[error("JetStream publication")]
    Publish(#[from] context::PublishError),
    #[error("JetStream pull")]
    Pull(#[from] consumer::pull::BatchError),
    #[error("JetStream delivery")]
    Delivery(#[source] async_nats::Error),
    #[error("NATS deadline")]
    Deadline(#[from] tokio::time::error::Elapsed),
    #[error("invalid JSON")]
    Json(#[from] serde_json::Error),
    #[error("missing notice or fact")]
    Missing,
    #[error("expected stream capacity rejection")]
    Capacity,
}

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        // Never signal by server name, a pidfile or a shared port.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[derive(serde::Deserialize)]
struct Ports {
    nats: Vec<String>,
}

impl Ports {
    fn loopback(self) -> Result<SocketAddrV4, Error> {
        let [url] = self.nats.as_slice() else {
            return Err(Error::Port);
        };
        let port = url
            .strip_prefix("nats://127.0.0.1:")
            .and_then(|s| s.parse().ok())
            .ok_or(Error::Port)?;
        Ok(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
    }
}

impl Server {
    fn spawn(dir: &Path, token: &str) -> Result<(Self, SocketAddrV4), Error> {
        let config = dir.join("server.conf");
        fs::write(&config, "authorization { token: $BENCH_TOKEN }\n")?;
        let mut server = Self(
            Command::new("nats-server")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("BENCH_TOKEN", token)
                .args(["-a", "127.0.0.1", "-p", "-1", "-js", "-sd"])
                .arg(dir.join("stream"))
                .arg("--ports_file_dir")
                .arg(dir)
                .arg("-c")
                .arg(config)
                .stdin(Stdio::null())
                .spawn()?,
        );
        let file = dir.join(format!("nats-server_{}.ports", server.0.id()));
        let start = Instant::now();
        while start.elapsed() < TIMEOUT && server.0.try_wait()?.is_none() {
            if file.try_exists()?
                && let Ok(ports) = serde_json::from_slice::<Ports>(&fs::read(&file)?)
            {
                return Ok((server, ports.loopback()?));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Err(Error::Port)
    }
}

pub(super) struct Broker {
    runtime: Runtime,
    client: Client,
    live: Subscriber,
    js: jetstream::Context,
    stream: stream::Stream,
    reader: consumer::PullConsumer,
    server: Server,
}

fn wait<T>(runtime: &Runtime, future: impl Future<Output = Result<T, Error>>) -> Result<T, Error> {
    runtime.block_on(async { tokio::time::timeout(TIMEOUT, future).await? })
}

impl Broker {
    pub fn start(dir: &Path) -> Result<Self, Error> {
        // NATS parses environment references as config values, including dates.
        let token = format!("bench_{}", uuid::Uuid::new_v4().simple());
        let (server, addr) = Server::spawn(dir, &token)?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let (client, live, js, stream, reader) = wait(&runtime, async {
            let client = ConnectOptions::with_token(token)
                .ignore_discovered_servers()
                .max_reconnects(0)
                .subscription_capacity(super::CAPACITY)
                .connect(addr.to_string())
                .await?;
            let live = client.subscribe(LIVE).await?;
            let js = jetstream::new(client.clone());
            let stream = js
                .get_or_create_stream(stream::Config {
                    name: "FACTS".into(),
                    subjects: vec![FACT.into()],
                    storage: stream::StorageType::File,
                    discard: stream::DiscardPolicy::New,
                    max_bytes: 1 << 20,
                    ..Default::default()
                })
                .await?;
            let reader = stream
                .get_or_create_consumer(
                    READER,
                    consumer::pull::Config {
                        durable_name: Some(READER.into()),
                        ack_policy: consumer::AckPolicy::Explicit,
                        ..Default::default()
                    },
                )
                .await?;
            client.flush().await?;
            Ok((client, live, js, stream, reader))
        })?;
        Ok(Self {
            runtime,
            client,
            live,
            js,
            stream,
            reader,
            server,
        })
    }

    pub fn pid(&self) -> u32 {
        self.server.0.id()
    }

    pub fn signal(&self) -> Result<(), Error> {
        wait(&self.runtime, async {
            self.client.publish(LIVE, "changed".into()).await?;
            Ok(())
        })
    }

    pub fn notice(&mut self) -> Result<(), Error> {
        wait(&self.runtime, async {
            self.live.next().await.ok_or(Error::Missing)?;
            Ok(())
        })
    }

    pub fn queued(&mut self) -> usize {
        // The preceding publish ack on this connection fences the Core burst.
        std::iter::from_fn(|| self.live.next().now_or_never().flatten()).count()
    }

    pub fn disconnect(&mut self) -> Result<(), Error> {
        wait(&self.runtime, async {
            self.live.unsubscribe().await?;
            self.client.flush().await?;
            Ok(())
        })
    }

    pub fn publish(&self, record: Record) -> Result<(), Error> {
        let payload = serde_json::to_vec(&record)?;
        wait(&self.runtime, async {
            self.js.publish(FACT, payload.into()).await?.await?;
            Ok(())
        })
    }

    pub fn pull(&self) -> Result<(Record, jetstream::Message), Error> {
        wait(&self.runtime, async {
            let mut batch = self
                .reader
                .batch()
                .max_messages(1)
                .expires(TIMEOUT)
                .messages()
                .await?;
            let msg = batch
                .next()
                .await
                .ok_or(Error::Missing)?
                .map_err(Error::Delivery)?;
            Ok((serde_json::from_slice(&msg.payload)?, msg))
        })
    }

    pub fn ack(&self, msg: jetstream::Message) -> Result<(), Error> {
        wait(&self.runtime, async {
            msg.double_ack().await.map_err(Error::Delivery)
        })
    }

    pub fn count(&mut self) -> Result<u64, Error> {
        wait(&self.runtime, async {
            Ok(self.stream.info().await?.state.messages)
        })
    }

    pub fn refuse_publish(&mut self, record: Record) -> Result<(), Error> {
        let mut config = self.stream.cached_info().config.clone();
        let before = self.count()?;
        config.max_bytes = 1;
        wait(&self.runtime, async {
            Ok(self.js.update_stream(config).await?)
        })?;
        match self.publish(record) {
            Err(Error::Publish(e))
                if e.source()
                    .and_then(|s| s.downcast_ref::<jetstream::Error>())
                    .is_some_and(|s| {
                        s.error_code() == jetstream::ErrorCode::STREAM_STORE_FAILED
                    })
                    && self.count()? == before =>
            {
                Ok(())
            }
            Err(e) => Err(e),
            Ok(()) => Err(Error::Capacity),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_port_file_cannot_redirect_the_client_off_loopback() {
        let ports = Ports {
            nats: vec!["nats://192.0.2.1:4222".into()],
        };
        assert!(matches!(ports.loopback(), Err(Error::Port)));
    }
}
