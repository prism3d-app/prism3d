//! Adapt the existing one-device Settings form to independently versioned
//! roles. All three slots are compared and changed in one Machines commit.

use axum::extract::Query;
use prism3d_contracts::{
    host::devices_v1::{BindingEdit, Transition},
    observations::measurements_v1::Resource,
};

use super::*;
use crate::home_assistant::power as legacy;

#[derive(Serialize)]
#[serde(untagged)]
enum Link {
    Reviewed(Binding),
    Dormant(legacy::Binding),
}

#[derive(Serialize)]
pub(super) struct List {
    bindings: Vec<Link>,
}

#[derive(Serialize)]
pub(super) struct Binding {
    printer_id: Uuid,
    revision: String,
    device_id: Uuid,
    device_name: String,
    entities: Slots<Uuid>,
}

// The query parameter and browser state both treat this as opaque. A legacy
// UUID can only remove its original legacy row, never an assignment.
impl Slots<Uuid> {
    fn revision(&self) -> String {
        let part = |id: Option<Uuid>| id.map(|id| id.to_string()).unwrap_or_default();
        format!(
            "v1:{}:{}:{}",
            part(self.plug_state),
            part(self.power),
            part(self.energy)
        )
    }

    fn parse(revision: &str) -> ApiResult<Self> {
        let mut parts = revision.strip_prefix("v1:").ok_or(CHANGED)?.split(':');
        let mut next = || match parts.next().ok_or(CHANGED)? {
            "" => Ok(None),
            id => Uuid::parse_str(id).map(Some).or(Err(CHANGED)),
        };
        let roles = Self {
            plug_state: next()?,
            power: next()?,
            energy: next()?,
        };
        if parts.next().is_some() || roles.empty() {
            return Err(CHANGED);
        }
        Ok(roles)
    }

    fn empty(&self) -> bool {
        self.plug_state.is_none() && self.power.is_none() && self.energy.is_none()
    }
}

impl Binding {
    fn saved(printer_id: Uuid, roles: &[store::Role]) -> ApiResult<Self> {
        let first = roles.first().ok_or(CHANGED)?;
        let mut revisions = Slots::default();
        let mut entities = Slots::default();
        for role in roles {
            *revisions.slot(role.key.capability)? = Some(Uuid::from(role.key.revision));
            *entities.slot(role.key.capability)? = Some(role.channel);
        }
        Ok(Self {
            printer_id,
            revision: revisions.revision(),
            device_id: first.device,
            device_name: first.name.clone().unwrap_or_else(|| "Power device".into()),
            entities,
        })
    }
}

pub(super) async fn bindings(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    headers: HeaderMap,
) -> ApiResult<Json<List>> {
    let caller = session(&app, &headers).await?;
    let _admin = devices
        .devices
        .hold_admin(&devices.grant, &caller)
        .await
        .map_err(failure)?;
    let mut bindings: Vec<_> = legacy::dormant(&devices.pool)
        .await?
        .into_iter()
        .map(Link::Dormant)
        .collect();
    for (printer, roles) in bounded(store::links(&devices.pool))
        .await
        .map_err(failure)?
    {
        bindings.push(Link::Reviewed(Binding::saved(printer, &roles)?));
    }
    Ok(Json(List { bindings }))
}

#[derive(Deserialize)]
pub(super) struct Edit {
    revision: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Selection {
    source_id: String,
    device_id: Uuid,
    device_name: String,
    entities: Slots<Uuid>,
}

impl Selection {
    fn selected(&self, target: Target) -> bool {
        let version = SourceVersion {
            source: target.endpoint.source,
            revision: target.revision,
        };
        self.source_id == discovery_version(version, target.endpoint.generation)
            && self.device_id == Uuid::from(target.endpoint.channel.device)
    }
}

async fn change(
    devices: &PowerDevices,
    caller: &Caller,
    printer: Uuid,
    mut prior: Slots<Uuid>,
    selection: Option<&Selection>,
) -> ApiResult<Vec<Transition>> {
    let mut targets = Vec::new();
    let mut entities = Slots::default();
    let mut label = None;
    if let Some(selection) = selection {
        // Re-probe on save. No display name, address or previously returned
        // discovery result proves the provider still owns this exact target.
        let catalog = devices
            .discover(caller)
            .await
            .map_err(failure)?
            .ok_or_else(|| failure(DeviceError::SourceChanged))?;
        targets.extend(catalog.targets().filter(|&t| selection.selected(t)));
        entities = selection.entities;
        label = Some(selection.device_name.clone());
    }
    let mut edits = Vec::new();
    for capability in [Capability::Switch, Capability::Power, Capability::Energy] {
        let target = match *entities.slot(capability)? {
            None => None,
            Some(id) => Some(
                targets
                    .iter()
                    .copied()
                    .find(|t| {
                        t.endpoint.channel.capability == capability
                            && Uuid::from(t.endpoint.channel.id) == id
                    })
                    .ok_or_else(|| failure(DeviceError::SourceChanged))?,
            ),
        };
        edits.push(BindingEdit {
            resource: Resource::Machine(printer.into()),
            capability,
            expected: prior.slot(capability)?.map(Into::into),
            selection: target,
        });
    }
    let hold = devices
        .devices
        .hold_edits(&devices.grant, caller, edits)
        .await
        .map_err(failure)?;
    let staged = bounded(store::stage(&devices.pool, hold, label, &*devices.clock))
        .await
        .map_err(failure)?;
    staged.commit().await.map_err(failure)
}

pub(super) async fn save(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    Path(printer): Path<Uuid>,
    Query(edit): Query<Edit>,
    headers: HeaderMap,
    body: Result<Json<Selection>, JsonRejection>,
) -> ApiResult<Json<Binding>> {
    let Json(selection) = body.map_err(unread_body)?;
    let caller = session(&app, &headers).await?;
    if selection.entities.empty()
        || selection.device_name.trim().is_empty()
        || selection.device_name.len() > 512
    {
        return Err(ApiError::Refused(
            "Choose a power device and at least one compatible role.",
        ));
    }
    let prior = edit
        .revision
        .as_deref()
        .map(Slots::parse)
        .transpose()?
        .unwrap_or_default();
    let transitions = change(&devices, &caller, printer, prior, Some(&selection)).await?;
    let mut revisions = Slots::default();
    for opened in transitions.iter().filter_map(|t| t.opened) {
        let channel = opened.endpoint.channel;
        *revisions.slot(channel.capability)? = Some(Uuid::from(opened.revision));
    }
    Ok(Json(Binding {
        printer_id: printer,
        revision: revisions.revision(),
        device_id: selection.device_id,
        device_name: selection.device_name,
        entities: selection.entities,
    }))
}

pub(super) async fn detach(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    Path(printer): Path<Uuid>,
    Query(edit): Query<Edit>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let revision = edit.revision.ok_or(CHANGED)?;
    if let Ok(revision) = Uuid::parse_str(&revision) {
        return legacy::detach(
            State(app),
            Path(printer),
            Query(legacy::Removal { revision }),
            headers,
        )
        .await;
    }
    let caller = session(&app, &headers).await?;
    change(&devices, &caller, printer, Slots::parse(&revision)?, None).await?;
    Ok(StatusCode::NO_CONTENT)
}
