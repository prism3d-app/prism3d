use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension,
    extract::{RawQuery, State},
    http::header,
    response::IntoResponse,
    routing::{MethodRouter, get},
};
use prism3d_contracts::{
    host::identity_v1::Caller,
    slicer_v2::{Format, PlateId},
    storage::temporary_v1::Reader,
};
use tokio::sync::Semaphore;

use super::{ApiError, User};
use crate::{
    Error, Jobs,
    model::{JobId, PLATES},
};

mod stream;

// Allow normal URL-encoded item lists, but bound parsing before decoding.
const QUERY_BYTES: usize = 4096;
// Preflight hashes each result and an idle body can pin up to 16 files.
const ACTIVE_ARCHIVES: usize = 4;

pub(super) fn route() -> MethodRouter<Arc<Jobs>> {
    get(download).layer(Extension(Arc::new(Semaphore::new(ACTIVE_ARCHIVES))))
}

async fn download(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Extension(slots): Extension<Arc<Semaphore>>,
    RawQuery(query): RawQuery,
) -> Result<impl IntoResponse, ApiError> {
    let items = parse(query.as_deref().ok_or(Error::Invalid)?)?;
    let permit = slots.try_acquire_owned().or(Err(Error::Busy))?;
    let files = preflight(&jobs, &user, items).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"sliced-plates.zip\"",
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        stream::body(files, permit),
    ))
}

struct Item {
    number: NonZeroU32,
    job: JobId,
    plate: PlateId,
}

fn parse(query: &str) -> Result<Vec<Item>, Error> {
    if query.len() > QUERY_BYTES {
        return Err(Error::Limit);
    }
    let fields: Vec<_> = url::form_urlencoded::parse(query.as_bytes())
        .take(PLATES + 1)
        .collect();
    if fields.len() > PLATES {
        return Err(Error::Limit);
    }
    if fields.len() < 2 {
        return Err(Error::Invalid);
    }
    let mut items: Vec<Item> = Vec::with_capacity(fields.len());
    for (key, value) in fields {
        if key != "item" {
            return Err(Error::Invalid);
        }
        let item = parse_item(&value)?;
        if items.iter().any(|previous| {
            previous.number == item.number
                || (previous.job, previous.plate) == (item.job, item.plate)
        }) {
            return Err(Error::Invalid);
        }
        items.push(item);
    }
    items.sort_unstable_by_key(|item| item.number);
    Ok(items)
}

fn parse_item(value: &str) -> Result<Item, Error> {
    let (number, reference) = value.split_once(':').ok_or(Error::Invalid)?;
    let (job, plate) = reference.split_once(':').ok_or(Error::Invalid)?;
    if !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Error::Invalid);
    }
    Ok(Item {
        number: number.parse().or(Err(Error::Invalid))?,
        job: JobId(job.parse().or(Err(Error::Invalid))?),
        plate: PlateId(plate.parse().or(Err(Error::Invalid))?),
    })
}

struct Entry {
    name: String,
    reader: Box<dyn Reader>,
}

async fn preflight(jobs: &Jobs, user: &Caller, items: Vec<Item>) -> Result<Vec<Entry>, Error> {
    let mut files = Vec::with_capacity(items.len());
    let mut source = None;
    for item in items {
        let (_hold, job, output) = jobs.output(user, item.job, item.plate).await?;
        // Unlike locating private history by logical file, an archive cannot
        // combine different revisions of the same file (or different drafts).
        let exact = job.request.source;
        if *source.get_or_insert(exact) != exact {
            return Err(Error::Invalid);
        }
        let extension = match output.summary.format {
            Format::Gcode => "gcode",
            Format::Bgcode => "bgcode",
            Format::SlicedThreeMf => "3mf",
        };
        files.push(Entry {
            name: format!("Plate-{}.{extension}", item.number),
            reader: output.stream,
        });
    }
    Ok(files)
}
