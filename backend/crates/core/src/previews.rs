//! Thumbnail queueing shared by uploads, replaces, version restores and the backfill (R10.4;
//! `queueThumbnail` of `lib/thumbnails.ts`).
//!
//! The renderers themselves run in the worker (`anticloud-worker` `handlers::thumbnail`), which
//! keeps the image, SVG and HTTP stacks out of every other binary.

use crate::error::AppResult;
use crate::jobs::{JobQueue, ThumbnailPayload};
use crate::model::{File, JobType};
use crate::preview_kind::supports_thumbnail;

/// `maxAttempts` of thumbnail jobs: one retry, then the content is marked as failed.
pub const THUMBNAIL_MAX_ATTEMPTS: i32 = 2;

/// What [`queue_thumbnail`] needs to know about a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThumbnailCandidate<'a> {
    /// The file.
    pub id: &'a str,
    /// Stored MIME type.
    pub mime_type: &'a str,
    /// Content size in bytes.
    pub size: i64,
    /// User-visible name (its extension picks office and text renderers).
    pub display_name: &'a str,
}

impl<'a> From<&'a File> for ThumbnailCandidate<'a> {
    fn from(file: &'a File) -> Self {
        Self {
            id: &file.id,
            mime_type: &file.mime_type,
            size: file.size,
            display_name: &file.display_name,
        }
    }
}

/// Queue a `THUMBNAIL` job when a preview is made for this content; returns whether one was
/// queued. `office_previews_enabled` is `Config::office_previews_enabled()`.
pub async fn queue_thumbnail(
    queue: &JobQueue,
    office_previews_enabled: bool,
    file: ThumbnailCandidate<'_>,
) -> AppResult<bool> {
    let size = u64::try_from(file.size).unwrap_or(0);
    if !supports_thumbnail(file.mime_type, size, file.display_name, office_previews_enabled) {
        return Ok(false);
    }
    let payload = ThumbnailPayload {
        file_id: file.id.to_owned(),
    };
    queue
        .enqueue_raw(
            JobType::Thumbnail,
            serde_json::to_value(&payload)?,
            THUMBNAIL_MAX_ATTEMPTS,
        )
        .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use ::redis::AsyncCommands;
    use secrecy::SecretString;
    use sqlx::PgPool;

    use super::*;
    use crate::ids::new_cuid;
    use crate::jobs::Lane;
    use crate::model::Job;
    use crate::redis::RedisHandle;

    #[sqlx::test(migrations = "../../migrations")]
    async fn queues_only_previewable_content_with_two_attempts(db: PgPool) {
        let url = std::env::var("TEST_REDIS_URL").expect("TEST_REDIS_URL must point at the dev Redis");
        let redis = RedisHandle::connect(&SecretString::from(url)).unwrap();
        let queue = JobQueue::with_key_prefix(db.clone(), redis.clone(), &format!("test:{}:job", new_cuid()));
        let file = |id, mime_type, display_name| ThumbnailCandidate {
            id,
            mime_type,
            size: 1024,
            display_name,
        };

        assert!(
            !queue_thumbnail(&queue, true, file("a", "application/zip", "a.zip"))
                .await
                .unwrap()
        );
        assert!(
            !queue_thumbnail(&queue, false, file("b", "application/msword", "b.doc"))
                .await
                .unwrap()
        );
        assert!(
            queue_thumbnail(&queue, false, file("c", "image/png", "c.png"))
                .await
                .unwrap()
        );

        let keys = queue.keys(Lane::Default);
        let ids: Vec<String> = redis.conn().lrange(&keys.queue, 0, -1).await.unwrap();
        assert_eq!(ids.len(), 1);
        let job = Job::find(&db, &ids[0]).await.unwrap().unwrap();
        assert_eq!(
            (job.kind, job.max_attempts),
            (JobType::Thumbnail, THUMBNAIL_MAX_ATTEMPTS)
        );
        assert_eq!(job.payload, serde_json::json!({"fileId": "c"}));
        let _: usize = redis.conn().del(&keys.queue).await.unwrap();
    }
}
