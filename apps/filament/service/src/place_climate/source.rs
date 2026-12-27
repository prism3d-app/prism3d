use std::sync::Arc;

use chrono::{DateTime, Utc};
use prism3d_contracts::host::configuration_v1::{SourceError, SourceGrant, SourceHold, SourceId};
use prism3d_contracts::observations::dryer_inputs_v1::{DryerInputIssuer, DryerInputReplay};
use prism3d_home_assistant::place_sensors::PlaceSourceConfiguration;
use prism3d_host::HostTransaction;
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use crate::{
    Failure, StartError,
    database::{Pool, query_pool},
};

/// Exactly one input path per installation and worker.
#[derive(Clone)]
pub struct Sources(Registration);

#[derive(Clone)]
enum Registration {
    Legacy(Arc<HostSource>),
    Ordered(Arc<Inputs>),
    Disconnected,
}

pub(crate) struct Inputs {
    pub issuer: DryerInputIssuer,
    pub reader: Arc<dyn DryerInputReplay>,
    pub now: Box<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

struct HostSource {
    port: Arc<dyn PlaceSourceConfiguration>,
    grant: SourceGrant,
}

/// Authority for the current dryer meter while operating on Filament's database.
pub(crate) enum MeterSource {
    Disconnected,
    Ordered(Arc<Inputs>),
    Held {
        source: SourceId,
        // The local admin operation keeps its existing Host guard instead.
        _hold: Option<SourceHold>,
    },
}

#[derive(Clone, Copy)]
pub(crate) enum MeterScope<'a> {
    Legacy(Option<SourceId>),
    Ordered(&'a Inputs),
}

impl MeterSource {
    pub(crate) fn scope(&self) -> MeterScope<'_> {
        match self {
            Self::Disconnected => MeterScope::Legacy(None),
            Self::Held { source, .. } => MeterScope::Legacy(Some(*source)),
            Self::Ordered(inputs) => MeterScope::Ordered(inputs),
        }
    }
}

impl Sources {
    /// Wire the configured Host source without giving Filament the Host database.
    pub fn from_release(port: Arc<dyn PlaceSourceConfiguration>, grant: SourceGrant) -> Self {
        Self(Registration::Legacy(Arc::new(HostSource { port, grant })))
    }

    /// Select Observations instead of the legacy inbox for this installation.
    /// Supply the migrated inventory, a trusted installation clock and
    /// exclusive custody of the writer until the new owner is mounted.
    ///
    /// # Errors
    /// Refuses cutover while legacy bindings or enabled detectors remain,
    /// even if the old monitor has already been unlinked.
    pub async fn ordered(
        pool: &Pool,
        issuer: DryerInputIssuer,
        reader: Arc<dyn DryerInputReplay>,
        now: impl Fn() -> DateTime<Utc> + Send + Sync + 'static,
    ) -> Result<Self, StartError> {
        let legacy = Query::select()
            .expr(Expr::val(1))
            .from(super::store::BINDINGS)
            .take();
        let enabled = Query::select()
            .expr(Expr::val(1))
            .from("dryer_settings")
            .and_where(Expr::col("ordered_inputs").not())
            .take();
        let pending: bool = query_pool!(
            pool,
            Query::select().expr(Expr::exists(legacy).or(Expr::exists(enabled))),
            query_scalar_with,
            fetch_one
        )
        .map_err(StartError::Database)?;
        if pending {
            return Err("Drain and disable legacy dryers and unlink place sensors before switching to ordered inputs.".into());
        }
        Ok(Self(Registration::Ordered(Arc::new(Inputs {
            issuer,
            reader,
            now: Box::new(now),
        }))))
    }

    /// Route fixtures have no Host source to read or change.
    pub(crate) fn disconnected() -> Self {
        Self(Registration::Disconnected)
    }

    pub(super) async fn hold_selection(
        &self,
        authority: Option<&mut HostTransaction<'static>>,
        source: Uuid,
        address: &str,
    ) -> Result<Option<SourceHold>, Failure> {
        let Registration::Legacy(host) = &self.0 else {
            return Err(SourceError::Changed.into());
        };
        if let Some(tx) = authority {
            host.port
                .check_selection_in(&host.grant, tx, source.into(), address)
                .await?;
            return Ok(None);
        }
        let hold = host
            .port
            .hold_selection(&host.grant, source.into(), address)
            .await?;
        Ok(Some(hold))
    }

    pub(crate) async fn meter_source(&self) -> Result<MeterSource, SourceError> {
        self.meter_source_with(None).await
    }

    pub(crate) async fn meter_source_with(
        &self,
        authority: Option<&mut HostTransaction<'static>>,
    ) -> Result<MeterSource, SourceError> {
        let host = match &self.0 {
            Registration::Ordered(inputs) => return Ok(MeterSource::Ordered(inputs.clone())),
            Registration::Disconnected => return Ok(MeterSource::Disconnected),
            Registration::Legacy(host) => host,
        };
        if let Some(tx) = authority {
            let version = host.port.current_source_in(&host.grant, tx).await?;
            return Ok(
                version.map_or(MeterSource::Disconnected, |version| MeterSource::Held {
                    source: version.source,
                    _hold: None,
                }),
            );
        }
        let Some(version) = host.port.current_source(&host.grant).await? else {
            return Ok(MeterSource::Disconnected);
        };
        let hold = host.port.hold_source(&host.grant, version).await?;
        Ok(MeterSource::Held {
            source: version.source,
            _hold: Some(hold),
        })
    }
}
