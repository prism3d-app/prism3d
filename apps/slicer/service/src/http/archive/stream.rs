use std::{
    io::{self, Write},
    sync::{Arc, Mutex, MutexGuard},
};

use axum::body::{Body, Bytes};
use prism3d_contracts::storage::objects_v1::StorageError;
use tokio::sync::OwnedSemaphorePermit;
use zip::{
    CompressionMethod, ZipWriter,
    result::ZipError,
    write::{SimpleFileOptions, StreamWriter},
};

use super::Entry;

// Each poll reads at most one block or emits ZIP metadata for up to 16 entries.
const BLOCK_BYTES: usize = 64 * 1024;

pub(super) fn body(files: Vec<Entry>, permit: OwnedSemaphorePermit) -> Body {
    let pending = Block::default();
    let archive = Archive {
        writer: Some(ZipWriter::new_stream(pending.clone())),
        pending,
        input: vec![0; BLOCK_BYTES],
        files: files.into_iter(),
        current: None,
        _permit: permit,
    };
    // No producer task or spool file. HTTP backpressure pauses reads; dropping
    // the body drops every remaining verified lease and returns the permit.
    Body::from_stream(futures_util::stream::try_unfold(
        archive,
        |mut archive| async move {
            Ok::<_, StreamError>(archive.next().await?.map(|bytes| (bytes, archive)))
        },
    ))
}

struct Archive {
    writer: Option<ZipWriter<StreamWriter<Block>>>,
    pending: Block,
    input: Vec<u8>,
    files: std::vec::IntoIter<Entry>,
    current: Option<Entry>,
    _permit: OwnedSemaphorePermit,
}

impl Archive {
    async fn next(&mut self) -> Result<Option<Bytes>, StreamError> {
        let Some(writer) = &mut self.writer else {
            return Ok(None);
        };
        if let Some(entry) = &mut self.current {
            let n = entry.reader.read(&mut self.input).await?;
            if n != 0 {
                writer.write_all(self.input.get(..n).ok_or(StorageError::Unverified)?)?;
                return Ok(Some(self.pending.take()?));
            }
        }
        self.current = self.files.next();
        if let Some(entry) = &self.current {
            writer.start_file(
                &entry.name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )?;
        } else if let Some(writer) = self.writer.take() {
            writer.finish()?;
        }
        Ok(Some(self.pending.take()?))
    }
}

#[derive(Debug, thiserror::Error)]
enum StreamError {
    #[error("could not read a verified slice")]
    Read(#[from] StorageError),
    #[error("could not write the archive")]
    Write(#[from] io::Error),
    #[error("could not format the archive")]
    Zip(#[from] ZipError),
}

// ZipWriter owns the sink and offers synchronous writes. Its writes and the
// body taking the block are sequential, with no guard held across an await.
#[derive(Clone, Default)]
struct Block(Arc<Mutex<Vec<u8>>>);

impl Block {
    fn take(&self) -> io::Result<Bytes> {
        let mut bytes = self.lock()?;
        Ok(Bytes::from(std::mem::take(&mut *bytes)))
    }

    fn lock(&self) -> io::Result<MutexGuard<'_, Vec<u8>>> {
        self.0
            .lock()
            .map_err(|poisoned| io::Error::other(poisoned.to_string()))
    }
}

impl Write for Block {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let mut block = self.lock()?;
        if bytes.len() > BLOCK_BYTES - block.len() {
            return Err(io::Error::other("ZIP write exceeded one block"));
        }
        block.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spill_cannot_grow_or_partially_overwrite_the_pending_block() {
        let mut block = Block::default();
        let payload = vec![0x5a; BLOCK_BYTES];
        block.write_all(&payload).unwrap();
        block.flush().unwrap();
        assert_eq!(
            block.write_all(&[0xff]).unwrap_err().kind(),
            io::ErrorKind::Other
        );
        assert_eq!(block.take().unwrap().as_ref(), payload);
        block.write_all(&[0xff]).unwrap();
        assert_eq!(block.take().unwrap().as_ref(), [0xff]);
    }
}
