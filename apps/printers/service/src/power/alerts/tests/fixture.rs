use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Authority, Capability, Catalog, Channel, Endpoint, Operation, PermissionHold, Provider,
            SourceHold, SwitchCommand, SwitchOutcome, Target, bind_devices,
        },
        identity_v1::{Action, Caller, IdentityError},
        notifications_v1::{
            ActionId, Content, Destination, Error, Grant, Notifications, Receipt, bind,
        },
    },
    observations::measurements_v1::{Finite, Quality, Reading, ResourceOwner, Unit},
};
use sea_query::{Expr, ExprTrait, Query};
use tokio::sync::Notify;

use super::super::*;
use crate::{
    Equipment,
    database::query_pool,
    power::PowerDevices,
    startup_tests::{IdentityFixture, listener, test_runtime},
    test_database::Database,
};

#[derive(Clone)]
struct Slot {
    catalog: Catalog,
    latest: Option<Sample>,
    now: DateTime<Utc>,
}

pub(super) struct Meter {
    slot: Mutex<Slot>,
    pub(crate) commands: Arc<AtomicUsize>,
    pub(crate) unreadable: AtomicBool,
    pub(crate) ambiguous: AtomicBool,
    pub(crate) wait: AtomicBool,
    pub(crate) entered: Notify,
    pub(crate) resume: Notify,
}

impl Meter {
    fn new(endpoint: Endpoint) -> (Self, Target) {
        let version = SourceVersion {
            source: endpoint.source,
            revision: Uuid::new_v4().into(),
        };
        let catalog = Catalog::new(version, endpoint.generation, [endpoint.channel]).unwrap();
        let target = catalog.targets().next().unwrap();
        (
            Self {
                slot: Mutex::new(Slot {
                    catalog,
                    latest: None,
                    now: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
                }),
                commands: Arc::default(),
                unreadable: AtomicBool::new(false),
                ambiguous: AtomicBool::new(false),
                wait: AtomicBool::new(false),
                entered: Notify::new(),
                resume: Notify::new(),
            },
            target,
        )
    }

    pub(crate) fn sample(&self, target: Target, reading: Reading) -> Sample {
        let mut slot = self.slot.lock().unwrap();
        slot.now += TimeDelta::seconds(1);
        let sample = Sample::new(
            target,
            Uuid::new_v4().into(),
            slot.now,
            slot.now + TimeDelta::seconds(2),
            Evidence::Measurement {
                unit: Unit::Watts,
                reading,
            },
        )
        .unwrap();
        slot.latest = Some(sample);
        sample
    }

    pub(crate) fn tick(&self) {
        self.slot.lock().unwrap().now += TimeDelta::seconds(3);
    }

    pub(crate) fn rotate(&self, endpoint: Endpoint) -> Target {
        let version = SourceVersion {
            source: endpoint.source,
            revision: Uuid::new_v4().into(),
        };
        let mut slot = self.slot.lock().unwrap();
        slot.latest = None;
        slot.catalog = Catalog::new(version, endpoint.generation, [endpoint.channel]).unwrap();
        slot.catalog.targets().next().unwrap()
    }
}

impl Provider for Meter {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { Ok(Some(self.slot.lock().unwrap().catalog.clone())) })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            if self.unreadable.load(Ordering::SeqCst) {
                return Err(DeviceError::Unavailable);
            }
            if self.ambiguous.load(Ordering::SeqCst) {
                return Err(DeviceError::Ambiguous);
            }
            if self.wait.swap(false, Ordering::SeqCst) {
                self.entered.notify_one();
                self.resume.notified().await;
            }
            let slot = self.slot.lock().unwrap().clone();
            if !slot
                .catalog
                .targets()
                .any(|target| target.endpoint == endpoint)
            {
                return Err(DeviceError::SourceChanged);
            }
            Ok(Box::new(Held(slot, self.commands.clone())) as Box<dyn SourceHold>)
        })
    }
}

struct Held(Slot, Arc<AtomicUsize>);

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.0.catalog
    }

    fn latest(&self) -> Option<Sample> {
        self.0.latest
    }

    fn now(&self) -> DateTime<Utc> {
        self.0.now
    }

    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        Box::pin(async move {
            self.1.fetch_add(1, Ordering::SeqCst);
            panic!("power alert attempted a command")
        })
    }
}

struct Admin(Arc<IdentityFixture>);

impl Authority for Admin {
    fn hold<'a>(&'a self, _: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            if self.0.denied.load(Ordering::SeqCst)
                || !self.0.verified_session.load(Ordering::SeqCst)
            {
                return Err(IdentityError::NotAdmitted.into());
            }
            if !self.0.admin.load(Ordering::SeqCst) || action != Action::Administer {
                return Err(IdentityError::Forbidden.into());
            }
            Ok(PermissionHold::from_guard(Uuid::nil().into(), ()))
        })
    }
}

pub(super) type Sent = (ActionId, Destination, String);

#[derive(Default)]
pub(super) struct Delivery {
    sent: Mutex<Vec<Sent>>,
    pub(crate) mode: AtomicUsize,
    pub(crate) arrived: Notify,
    pub(crate) resume: Notify,
}

pub(super) fn recipient(id: u128) -> Selection {
    Selection {
        id: Uuid::from_u128(id),
        revision: Uuid::from_u128(id + 10),
    }
}

impl Delivery {
    pub(crate) fn sender(self: &Arc<Self>) -> Sender {
        let (grant, _) = bind(prism3d_contracts::host::notifications_v1::Caller::Machines);
        Sender {
            grant,
            host: Box::new(Port(self.clone())),
        }
    }

    pub(crate) fn sent(&self) -> Vec<Sent> {
        self.sent.lock().unwrap().clone()
    }
}

struct Port(Arc<Delivery>);

impl prism3d_contracts::host::notification_attachments_v1::Attachments for Port {
    fn photo_destinations<'a>(
        &'a self,
        _: &'a Grant,
    ) -> prism3d_contracts::host::notifications_v1::Operation<'a, Vec<Destination>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn deliver_with_photo<'a>(
        &'a self,
        _: &'a Grant,
        _: ActionId,
        _: Destination,
        _: &'a str,
        _: prism3d_contracts::host::notification_attachments_v1::Photo<'a>,
    ) -> prism3d_contracts::host::notifications_v1::Operation<'a, Receipt> {
        panic!("power alerts never use the photo operation")
    }
}

impl Notifications for Port {
    fn destinations<'a>(
        &'a self,
        _: &'a Grant,
    ) -> prism3d_contracts::host::notifications_v1::Operation<'a, Vec<Destination>> {
        Box::pin(async {
            match self.0.mode.load(Ordering::SeqCst) {
                5 => {
                    self.0.arrived.notify_one();
                    self.0.resume.notified().await;
                }
                6 => return Err(Error::Unavailable),
                _ => {}
            }
            Ok([1, 2, 3].map(|id| recipient(id).destination()).to_vec())
        })
    }

    fn deliver<'a>(
        &'a self,
        _: &'a Grant,
        action: ActionId,
        destination: Destination,
        content: Content<'a>,
    ) -> prism3d_contracts::host::notifications_v1::Operation<'a, Receipt> {
        Box::pin(async move {
            let Content::Printer(text) = content else {
                panic!("power alert must send text only");
            };
            self.0
                .sent
                .lock()
                .unwrap()
                .push((action, destination, text.into()));
            match self.0.mode.load(Ordering::SeqCst) {
                1 => Ok(Receipt::Failed),
                2 => Err(Error::Unavailable),
                3 => {
                    self.0.arrived.notify_one();
                    self.0.resume.notified().await;
                    Ok(Receipt::Delivered)
                }
                4 => Err(Error::Changed),
                _ => Ok(Receipt::Delivered),
            }
        })
    }

    fn receipt<'a>(
        &'a self,
        _: &'a Grant,
        _: ActionId,
        _: Destination,
    ) -> prism3d_contracts::host::notifications_v1::Operation<'a, Option<Receipt>> {
        Box::pin(async { Ok(None) })
    }
}

pub(super) struct Fixture {
    pub(crate) inputs: Inputs,
    pub(crate) meter: Arc<Meter>,
    pub(crate) target: Target,
    pub(crate) printer: Uuid,
    pub(crate) binding: Uuid,
    pub(crate) delivery: Arc<Delivery>,
    pub(crate) sender: Sender,
    _db: Database,
}

impl Fixture {
    pub(crate) async fn new() -> Self {
        let db = Database::new().await;
        let printer = Uuid::new_v4();
        let id = Query::insert()
            .into_table("printers")
            .columns(["id", "name"])
            .values_panic([Expr::val(printer), Expr::val("Bench {watts}")])
            .take();
        query_pool!(&db.pool, id, query_with, execute).unwrap();
        let endpoint = Endpoint {
            source: Uuid::new_v4().into(),
            generation: Uuid::new_v4().into(),
            channel: Channel {
                capability: Capability::Power,
                device: Uuid::new_v4().into(),
                id: Uuid::new_v4().into(),
            },
        };
        let (meter, target) = Meter::new(endpoint);
        let meter = Arc::new(meter);
        let inputs = Inputs {
            pool: db.pool.clone(),
            source: MeterSource::new(meter.clone()),
        };
        let delivery = Arc::new(Delivery::default());
        let mut fixture = Self {
            inputs,
            meter,
            target,
            printer,
            binding: Uuid::nil(),
            sender: delivery.sender(),
            delivery,
            _db: db,
        };
        fixture.rebind().await;
        fixture
    }

    pub(crate) async fn rebind(&mut self) {
        let pool = &self.inputs.pool;
        let from = self
            .meter
            .slot
            .lock()
            .unwrap()
            .now
            .timestamp_nanos_opt()
            .unwrap();
        let prior = Query::update()
            .table("printer_power_assignments")
            .value("until_ns", from)
            .and_where(Expr::col("revision").eq(self.binding))
            .take();
        query_pool!(pool, prior, query_with, execute).unwrap();
        let select = Query::select()
            .column("connection_revision")
            .from("printers")
            .and_where(Expr::col("id").eq(self.printer))
            .take();
        let connection: Uuid = query_pool!(pool, select, query_scalar_with, fetch_one).unwrap();
        self.binding = Uuid::new_v4();
        let ep = self.target.endpoint;
        let insert = Query::insert()
            .into_table("printer_power_assignments")
            .columns([
                "revision",
                "printer_id",
                "connection_revision",
                "capability",
                "source_id",
                "generation",
                "device_id",
                "channel_id",
                "from_ns",
                "device_name",
            ])
            .values_panic([
                Expr::val(self.binding),
                Expr::val(self.printer),
                Expr::val(connection),
                Expr::val("power"),
                Expr::val(Uuid::from(ep.source)),
                Expr::val(Uuid::from(ep.generation)),
                Expr::val(Uuid::from(ep.channel.device)),
                Expr::val(Uuid::from(ep.channel.id)),
                Expr::val(from),
                Expr::val("Workshop meter"),
            ])
            .take();
        query_pool!(pool, insert, query_with, execute).unwrap();
    }

    pub(crate) fn config(&self, ids: &[u128]) -> Configuration {
        Configuration {
            binding: self.binding,
            source_revision: self.target.revision.into(),
            threshold: 250.0,
            destinations: ids.iter().map(|&id| recipient(id)).collect(),
            message: "{printer}: {watts} W".into(),
        }
    }

    pub(crate) async fn save(&self, config: Option<Configuration>) {
        let now = self
            .meter
            .slot
            .lock()
            .unwrap()
            .now
            .timestamp_nanos_opt()
            .unwrap();
        let mut tx = self.inputs.pool.begin().await.unwrap();
        let old = store::locked(&mut tx, self.printer).await.unwrap();
        store::save(&mut tx, self.printer, old, config, now)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    pub(crate) async fn report(&self, watts: f64) {
        self.read(reading(watts, Quality::Measured)).await;
    }

    pub(crate) async fn read(&self, reading: Reading) {
        let sample = self.meter.sample(self.target, reading);
        self.inputs.observe(vec![sample]).await;
    }

    pub(crate) async fn drain(&self) -> bool {
        worker::drain(&self.inputs, &self.sender).await.unwrap()
    }

    pub(crate) async fn api(&self) -> (String, Arc<IdentityFixture>, tokio::task::JoinHandle<()>) {
        let identity = Arc::new(IdentityFixture::default());
        let equipment = Equipment::configured(std::path::Path::new("."), "off").unwrap();
        let owner = Arc::new(Admin(identity.clone()));
        let devices = PowerDevices::new(self.inputs.pool.clone(), |bindings| {
            bind_devices(ResourceOwner::Machines, owner, self.meter.clone(), bindings)
        });
        let runtime = test_runtime(&self.inputs.pool, identity.clone(), equipment).await;
        let Sender { host, grant } = self.delivery.sender();
        let (runtime, _) = runtime
            .with_power_devices(devices)
            .with_job_alerts(host, grant)
            .with_power_alerts(self.inputs.source.clone());
        let (base, server) = listener(runtime.routes()).await;
        (
            format!("{base}/api/printers/power-alerts"),
            identity,
            server,
        )
    }
}

pub(super) fn reading(watts: f64, quality: Quality) -> Reading {
    Reading::Available {
        value: Finite::new(watts).unwrap(),
        target: None,
        quality,
    }
}
