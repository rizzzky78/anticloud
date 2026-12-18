//! S3-compatible object storage, the only code that talks to the bucket (R0.4/R4.1; port of
//! `lib/storage.ts`).
//!
//! R0 provides the client, [`Storage::ensure_bucket`] and [`Storage::health`]; uploads,
//! downloads and object keys arrive with R4. The same `MINIO_*` settings point at a local
//! MinIO or a cloud provider (R2, AWS S3, B2), as in the TS client.

use std::sync::Arc;

use aws_sdk_s3::Client;
use aws_sdk_s3::config::{BehaviorVersion, Builder, Credentials, Region};
use aws_sdk_s3::operation::create_bucket::CreateBucketError;
use aws_sdk_s3::operation::head_bucket::HeadBucketError;
use aws_sdk_s3::types::{BucketLocationConstraint, CreateBucketConfiguration};
use secrecy::ExposeSecret;

use crate::config::MinioConfig;
use crate::error::{AppError, AppResult};

/// Region signed with when `MINIO_REGION` is unset (what MinIO and the JS SDK assume).
const DEFAULT_REGION: &str = "us-east-1";

/// Handle to the single bucket. Cheap to clone (the SDK client is `Arc` inside).
#[derive(Clone, Debug)]
pub struct Storage {
    client: Client,
    bucket: Arc<str>,
    region: Option<String>,
}

impl Storage {
    /// Build the client. No network I/O happens here.
    #[must_use]
    pub fn new(minio: &MinioConfig) -> Self {
        let credentials = Credentials::new(
            minio.access_key.clone(),
            minio.secret_key.expose_secret().to_owned(),
            None,
            None,
            "anticloud-config",
        );
        let config = Builder::new()
            .behavior_version(BehaviorVersion::latest())
            .endpoint_url(minio.endpoint_url())
            .region(Region::new(
                minio.region.clone().unwrap_or_else(|| DEFAULT_REGION.to_owned()),
            ))
            .credentials_provider(credentials)
            .force_path_style(minio.path_style())
            .build();
        Self {
            client: Client::from_conf(config),
            bucket: Arc::from(minio.bucket.as_str()),
            region: minio.region.clone(),
        }
    }

    /// The raw SDK client, for the object operations added in R4.
    #[must_use]
    pub fn client(&self) -> &Client {
        &self.client
    }

    /// Name of the bucket every object lives in.
    #[must_use]
    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    /// Create the bucket if it does not exist yet. Called on API boot so a fresh environment
    /// does not fail every upload with `NoSuchBucket`.
    pub async fn ensure_bucket(&self) -> AppResult<()> {
        match self.client.head_bucket().bucket(self.bucket()).send().await {
            Ok(_) => return Ok(()),
            Err(err) if err.as_service_error().is_some_and(HeadBucketError::is_not_found) => {}
            Err(err) => return Err(AppError::internal(err)),
        }
        let mut create = self.client.create_bucket().bucket(self.bucket());
        // Like the JS SDK: a non-default region is sent as the location constraint.
        if let Some(region) = self.region.as_deref().filter(|r| *r != DEFAULT_REGION) {
            create = create.create_bucket_configuration(
                CreateBucketConfiguration::builder()
                    .location_constraint(BucketLocationConstraint::from(region))
                    .build(),
            );
        }
        match create.send().await {
            Ok(_) => {
                tracing::info!(bucket = self.bucket(), "created storage bucket");
                Ok(())
            }
            // Another process created it between the two calls.
            Err(err)
                if err
                    .as_service_error()
                    .is_some_and(CreateBucketError::is_bucket_already_owned_by_you) =>
            {
                Ok(())
            }
            Err(err) => Err(AppError::internal(err)),
        }
    }

    /// Readiness probe: `HeadBucket` on the configured bucket.
    pub async fn health(&self) -> AppResult<()> {
        self.client
            .head_bucket()
            .bucket(self.bucket())
            .send()
            .await
            .map(|_| ())
            .map_err(AppError::internal)
    }
}
