//! Measure incoming bytes, not completed multipart fields. A single large
//! plate can legitimately take many minutes to cross a slower connection.

use super::*;
use futures_util::StreamExt;
use tokio::{
    sync::Notify,
    time::{sleep, timeout},
};

const STALL: Duration = Duration::from_secs(60);
const OVERALL: Duration = Duration::from_secs(60 * 60);

pub(super) async fn receive(
    jobs: &Jobs,
    user: &Caller,
    request: Request,
) -> Result<(model::Request, Vec<crate::files::Staged>), ApiError> {
    let progress = Arc::new(Notify::new());
    let signal = progress.clone();
    let request = request.map(|body| {
        let bytes = body.into_data_stream().inspect(move |chunk| {
            if chunk.as_ref().is_ok_and(|data| !data.is_empty()) {
                signal.notify_one();
            }
        });
        StreamBody::from_stream(bytes)
    });
    let multipart = Multipart::from_request(request, &())
        .await
        .or(Err(Error::Invalid))?;
    let operation = read(jobs, user, multipart);
    tokio::pin!(operation);
    timeout(OVERALL, async {
        loop {
            tokio::select! {
                result=&mut operation=>return result,
                ()=progress.notified()=>{},
                ()=sleep(STALL)=>return Err(ApiError::Timeout),
            }
        }
    })
    .await
    .or(Err(ApiError::Timeout))?
}
