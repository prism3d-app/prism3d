use aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output;
use prism3d_contracts::storage::objects_v1::StorageError;
use tracing::instrument::WithSubscriber;

use super::{Bucket, MARKER_BYTES, MARKER_KEY, PutFailure};

enum Namespace {
    Empty,
    MarkerOnly,
}

impl Bucket {
    /// A fresh claim must not adopt any existing marker, even a matching one.
    pub(crate) async fn enroll(&self) -> Result<(), PutFailure> {
        match self.namespace().await.map_err(PutFailure::BeforePut)? {
            Namespace::Empty => self
                .install_marker()
                .await
                .map_err(PutFailure::AfterAttempt),
            Namespace::MarkerOnly => Err(PutFailure::BeforePut(StorageError::Conflict)),
        }
    }

    /// An earlier PUT for this durable claim may still complete. Never replace
    /// its marker or infer success from a failed conditional PUT.
    pub(crate) async fn resume_enrollment(&self) -> Result<(), StorageError> {
        match self.namespace().await? {
            Namespace::Empty => self.install_marker().await,
            Namespace::MarkerOnly => self.verify().await,
        }
    }

    // Deployment must exclude replacement and outside writes throughout use.
    // A complete listing is an extra check, not that exclusion.
    async fn namespace(&self) -> Result<Namespace, StorageError> {
        let listing = self
            .client
            .list_objects_v2()
            .bucket(&self.name)
            .max_keys(1)
            .send()
            .with_subscriber(tracing::Dispatch::none())
            .await
            .map_err(|_sdk| StorageError::Unavailable)?;
        Namespace::from_listing(&listing)
    }

    async fn install_marker(&self) -> Result<(), StorageError> {
        let marker = self.marker.hyphenated().to_string();
        self.put_new(MARKER_KEY, MARKER_BYTES.into(), marker.into_bytes().into())
            .await?;
        self.confirm_put().await
    }
}

impl Namespace {
    fn from_listing(listing: &ListObjectsV2Output) -> Result<Self, StorageError> {
        if listing.is_truncated() == Some(true)
            || listing.next_continuation_token().is_some()
            || !listing.common_prefixes().is_empty()
        {
            return Err(StorageError::Conflict);
        }
        if listing.is_truncated() != Some(false) || listing.prefix().is_some_and(|p| !p.is_empty())
        {
            return Err(StorageError::Unavailable);
        }
        match (listing.contents(), listing.key_count()) {
            ([], Some(0)) => Ok(Namespace::Empty),
            ([only], Some(1)) if only.key() == Some(MARKER_KEY) => Ok(Namespace::MarkerOnly),
            ([], _) => Err(StorageError::Unavailable),
            _ => Err(StorageError::Conflict),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_page_is_not_evidence_of_an_empty_bucket() {
        let empty = ListObjectsV2Output::builder()
            .is_truncated(false)
            .key_count(0);
        for page in [
            empty.clone().prefix("other/").build(),
            empty.clone().key_count(1).build(),
            empty.clone().set_is_truncated(None).build(),
        ] {
            assert_eq!(
                Namespace::from_listing(&page).err(),
                Some(StorageError::Unavailable)
            );
        }
        let continued = empty.next_continuation_token("next").build();
        assert_eq!(
            Namespace::from_listing(&continued).err(),
            Some(StorageError::Conflict)
        );
    }
}
