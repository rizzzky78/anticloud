//! Typed, validated environment contract (R0.2; port of `lib/env.ts`).
//!
//! The only module of the backend that reads the process environment (`RUST_MIGRATION.md`
//! §7.7). It accepts every variable `lib/env.ts` accepts, with the same names, defaults,
//! bounds and messages, so one `.env` drives both stacks while they run side by side. The
//! variables added by the Rust migration (R0 §1) follow the same rules.
//!
//! Every problem is collected before failing, like `parseEnv`, so an operator fixes the whole
//! file in one pass. Secrets are `SecretString`: their `Debug` prints `[REDACTED]`, which makes
//! the derived `Debug` of [`Config`] safe to log.

use std::collections::HashMap;
use std::net::SocketAddr;

use secrecy::SecretString;
use url::Url;

/// Default pool size of the API process (`DATABASE_MAX_CONNECTIONS` unset).
pub const API_DEFAULT_MAX_CONNECTIONS: u32 = 20;
/// Default pool size of the worker process (`DATABASE_MAX_CONNECTIONS` unset).
pub const WORKER_DEFAULT_MAX_CONNECTIONS: u32 = 10;

/// Runtime mode (`NODE_ENV`), shared with the Next.js app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeEnv {
    /// Local development (the default).
    Development,
    /// Test runs.
    Test,
    /// Production deployments.
    Production,
}

/// Log output format (`LOG_FORMAT`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    /// One JSON object per line, for log shippers (default in production).
    Json,
    /// Human-readable multi-line output (default elsewhere).
    Pretty,
}

/// S3-compatible object storage settings (`MINIO_*`). Grouped so `Storage` can be built
/// from it alone, and so tests can point it at their own bucket.
#[derive(Debug, Clone)]
pub struct MinioConfig {
    /// Host name or IP of the S3 endpoint (no scheme, no port).
    pub endpoint: String,
    /// Endpoint port.
    pub port: u16,
    /// Access key id.
    pub access_key: String,
    /// Secret access key.
    pub secret_key: SecretString,
    /// The single bucket every object lives in.
    pub bucket: String,
    /// Speak HTTPS to the endpoint.
    pub use_ssl: bool,
    /// Region for cloud providers (`auto` for R2); `None` for a local MinIO.
    pub region: Option<String>,
    /// Explicit addressing style; `None` lets [`MinioConfig::path_style`] decide.
    pub path_style: Option<bool>,
}

impl MinioConfig {
    /// Endpoint URL handed to the S3 client, e.g. `http://minio:9000`.
    #[must_use]
    pub fn endpoint_url(&self) -> String {
        let scheme = if self.use_ssl { "https" } else { "http" };
        format!("{scheme}://{}:{}", self.endpoint, self.port)
    }

    /// Whether to use path-style addressing. Defaults like the `minio` JS SDK: path style
    /// everywhere except AWS, which uses virtual-hosted style.
    #[must_use]
    pub fn path_style(&self) -> bool {
        self.path_style
            .unwrap_or_else(|| !self.endpoint.ends_with("amazonaws.com"))
    }
}

/// The validated environment. Built once in `main` and shared as `Arc<Config>`.
#[derive(Debug, Clone)]
pub struct Config {
    /// `NODE_ENV`.
    pub node_env: NodeEnv,
    /// `DATABASE_URL` (holds credentials, hence secret).
    pub database_url: SecretString,
    /// `REDIS_URL` (may hold a password, hence secret).
    pub redis_url: SecretString,
    /// `MINIO_*`.
    pub minio: MinioConfig,
    /// `BETTER_AUTH_SECRET`: key of the session-cookie HMAC and the OAuth token cipher.
    pub better_auth_secret: SecretString,
    /// `BETTER_AUTH_URL`.
    pub better_auth_url: Url,
    /// `APP_URL`.
    pub app_url: Url,
    /// `TRUSTED_ORIGINS`, raw; use [`Config::app_origins`].
    pub trusted_origins: Option<String>,
    /// `CRON_SECRET`.
    pub cron_secret: SecretString,
    /// `FILE_VERSION_LIMIT`: previous versions kept per file, 0 disables history.
    pub file_version_limit: u32,
    /// `DEFAULT_STORAGE_QUOTA_MB`: 0 means unlimited.
    pub default_storage_quota_mb: u64,
    /// `ALLOW_SIGNUP`.
    pub allow_signup: bool,
    /// `GOOGLE_CLIENT_ID`.
    pub google_client_id: Option<String>,
    /// `GOOGLE_CLIENT_SECRET`.
    pub google_client_secret: Option<SecretString>,
    /// `GOOGLE_OAUTH_URL`: Google's OAuth 2.0 endpoint base (token refresh, revoke). Default
    /// `https://oauth2.googleapis.com`; tests point it at a mock server.
    pub google_oauth_url: Url,
    /// `GOOGLE_API_URL`: base of the Drive v3 REST and upload endpoints. Default
    /// `https://www.googleapis.com`; tests point it at a mock server.
    pub google_api_url: Url,
    /// `EMAIL_FROM`.
    pub email_from: Option<String>,
    /// `RESEND_API_KEY`.
    pub resend_api_key: Option<SecretString>,
    /// `SMTP_URL` (may hold credentials, hence secret).
    pub smtp_url: Option<SecretString>,
    /// `CLAMAV_HOST`.
    pub clamav_host: Option<String>,
    /// `CLAMAV_PORT`.
    pub clamav_port: u16,
    /// `CLAMAV_TIMEOUT_MS`: idle socket timeout while streaming to clamd.
    pub clamav_timeout_ms: u64,
    /// `CLAMAV_SCAN_TIMEOUT_MS`: wait for the verdict after the last byte.
    pub clamav_scan_timeout_ms: u64,
    /// `CLAMAV_SCAN_CONCURRENCY`.
    pub clamav_scan_concurrency: u32,
    /// `CLAMAV_MAX_SCAN_MB`.
    pub clamav_max_scan_mb: u64,
    /// `CLAMAV_STRICT`.
    pub clamav_strict: bool,
    /// `GOTENBERG_URL`.
    pub gotenberg_url: Option<Url>,
    /// `API_BIND`: socket address the API listens on.
    pub api_bind: SocketAddr,
    /// `INTERNAL_API_SECRET`: bearer secret of the internal auth bridge (R2).
    pub internal_api_secret: SecretString,
    /// `WEB_INTERNAL_URL`: Next.js base URL on the private network (auth bridge, R2).
    pub web_internal_url: Url,
    /// `DATABASE_MAX_CONNECTIONS`; `None` lets each binary pick its default.
    pub database_max_connections: Option<u32>,
    /// `RUST_LOG`: tracing filter directives.
    pub rust_log: String,
    /// `LOG_FORMAT`.
    pub log_format: LogFormat,
    /// `SHUTDOWN_GRACE_SECONDS`: how long in-flight work may drain after SIGTERM.
    pub shutdown_grace_seconds: u64,
    /// `WORKER_DEFAULT_CONCURRENCY`: consumers of the worker's default lane (R9.2). Default 1,
    /// the same as `worker.ts`.
    pub worker_default_concurrency: u32,
}

/// Every problem found in the environment, rendered like `parseEnv` in `lib/env.ts`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error(
    "Invalid environment configuration. Fix the following variable(s):\n{}\nSee .env.example for the full contract.",
    .issues.iter().map(|i| format!("  - {i}")).collect::<Vec<_>>().join("\n")
)]
pub struct ConfigError {
    /// `NAME: message` lines, in declaration order. Never contains a value.
    pub issues: Vec<String>,
}

impl Config {
    /// Load and validate the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Load and validate from a map, for tests and tools (no process-global mutation).
    pub fn from_map(map: &HashMap<String, String>) -> Result<Self, ConfigError> {
        Self::from_lookup(|name| map.get(name).cloned())
    }

    /// Load and validate through an arbitrary lookup.
    #[allow(
        clippy::too_many_lines,
        reason = "one statement per variable, in lib/env.ts order"
    )]
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let mut r = Reader {
            lookup: &lookup,
            issues: Vec::new(),
        };

        let node_env = match r.raw("NODE_ENV").as_deref() {
            None | Some("development") => NodeEnv::Development,
            Some("test") => NodeEnv::Test,
            Some("production") => NodeEnv::Production,
            Some(_) => {
                r.issue(
                    "NODE_ENV",
                    r#"must be one of "development", "test", "production""#,
                );
                NodeEnv::Development
            }
        };

        let database_url = r.url("DATABASE_URL", "must be a valid postgres connection URL");
        let redis_url = r.url("REDIS_URL", "must be a valid redis connection URL");
        let minio_endpoint = r.required("MINIO_ENDPOINT");
        let minio_port = r.int("MINIO_PORT", None, 1, 65_535, "must be a valid port");
        let minio_access_key = r.required("MINIO_ACCESS_KEY");
        let minio_secret_key = r.required("MINIO_SECRET_KEY");
        let minio_bucket = r.required("MINIO_BUCKET");
        let minio_use_ssl = r.bool("MINIO_USE_SSL", Some(false));
        let minio_region = r.optional_min("MINIO_REGION", 1);
        let minio_path_style = r.bool("MINIO_PATH_STYLE", None);
        let better_auth_secret = r.min_len("BETTER_AUTH_SECRET", 32);
        let better_auth_url = r.url("BETTER_AUTH_URL", "must be a valid URL");
        let app_url = r.url("APP_URL", "must be a valid URL");
        let trusted_origins = r.raw("TRUSTED_ORIGINS");
        if let Some(list) = &trusted_origins
            && !list
                .split(',')
                .map(str::trim)
                .filter(|o| !o.is_empty())
                .all(|o| Url::parse(o).is_ok())
        {
            r.issue("TRUSTED_ORIGINS", "must be a comma-separated list of URLs");
        }
        let cron_secret = r.min_len("CRON_SECRET", 16);
        let file_version_limit = r.int("FILE_VERSION_LIMIT", Some(20), 0, 1000, "");
        let default_storage_quota_mb = r.int("DEFAULT_STORAGE_QUOTA_MB", Some(0), 0, u64::MAX, "");
        let allow_signup = r.bool("ALLOW_SIGNUP", Some(true));
        let google_client_id = r.blank_as_unset("GOOGLE_CLIENT_ID", 1);
        let google_client_secret = r.blank_as_unset("GOOGLE_CLIENT_SECRET", 1);
        if google_client_id.is_some() != google_client_secret.is_some() {
            r.issue(
                "GOOGLE_CLIENT_ID",
                "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together",
            );
        }
        let email_from = r.blank_as_unset("EMAIL_FROM", 3);
        let resend_api_key = r.blank_as_unset("RESEND_API_KEY", 1);
        let smtp_url = r.blank_as_unset("SMTP_URL", 0);
        if let Some(v) = &smtp_url
            && !((v.starts_with("smtp://") || v.starts_with("smtps://")) && Url::parse(v).is_ok())
        {
            r.issue("SMTP_URL", "must be an smtp:// or smtps:// URL");
        }
        let clamav_host = r.blank_as_unset("CLAMAV_HOST", 1);
        let clamav_port = r.int("CLAMAV_PORT", Some(3310), 1, 65_535, "");
        let clamav_timeout_ms = r.int("CLAMAV_TIMEOUT_MS", Some(60_000), 1000, 600_000, "");
        let clamav_scan_timeout_ms = r.int("CLAMAV_SCAN_TIMEOUT_MS", Some(600_000), 10_000, 1_500_000, "");
        let clamav_scan_concurrency = r.int("CLAMAV_SCAN_CONCURRENCY", Some(3), 1, 32, "");
        let clamav_max_scan_mb = r.int("CLAMAV_MAX_SCAN_MB", Some(512), 1, 2048, "");
        let clamav_strict = r.bool("CLAMAV_STRICT", Some(true));
        let gotenberg_url = r.blank_as_unset("GOTENBERG_URL", 0).and_then(|v| {
            let url = Url::parse(&v).ok();
            if url.is_none() {
                r.issue("GOTENBERG_URL", "Invalid URL");
            }
            url
        });

        // The variables added by the Rust migration treat a blank value as unset, so the
        // `NAME=` placeholders in `.env.example` mean "use the default".
        let api_bind = match r.present("API_BIND") {
            None => Some(SocketAddr::from(([0, 0, 0, 0], 8080))),
            Some(v) => {
                let parsed = v.parse::<SocketAddr>().ok();
                if parsed.is_none() {
                    r.issue("API_BIND", "must be a socket address like 0.0.0.0:8080");
                }
                parsed
            }
        };
        let internal_api_secret = r.min_len("INTERNAL_API_SECRET", 32);
        let web_internal_url = match r.present("WEB_INTERNAL_URL") {
            None => Some("http://anticloud-production:3000".to_owned()),
            Some(_) => r.url("WEB_INTERNAL_URL", "must be a valid URL"),
        };
        let database_max_connections = if r.present("DATABASE_MAX_CONNECTIONS").is_some() {
            r.int("DATABASE_MAX_CONNECTIONS", None, 1, 1000, "")
        } else {
            None
        };
        let rust_log = r
            .present("RUST_LOG")
            .unwrap_or_else(|| "info,anticloud=info,tower_http=info".to_owned());
        let log_format = match r.present("LOG_FORMAT").as_deref() {
            None if node_env == NodeEnv::Production => LogFormat::Json,
            Some("json") => LogFormat::Json,
            None | Some("pretty") => LogFormat::Pretty,
            Some(_) => {
                r.issue("LOG_FORMAT", r#"must be one of "json", "pretty""#);
                LogFormat::Pretty
            }
        };
        let shutdown_grace_seconds = if r.present("SHUTDOWN_GRACE_SECONDS").is_some() {
            r.int("SHUTDOWN_GRACE_SECONDS", None, 1, 600, "")
        } else {
            Some(30)
        };
        let google_oauth_url = match r.present("GOOGLE_OAUTH_URL") {
            None => Some("https://oauth2.googleapis.com".to_owned()),
            Some(_) => r.url("GOOGLE_OAUTH_URL", "must be a valid URL"),
        };
        let google_api_url = match r.present("GOOGLE_API_URL") {
            None => Some("https://www.googleapis.com".to_owned()),
            Some(_) => r.url("GOOGLE_API_URL", "must be a valid URL"),
        };
        let worker_default_concurrency = if r.present("WORKER_DEFAULT_CONCURRENCY").is_some() {
            r.int("WORKER_DEFAULT_CONCURRENCY", None, 1, 32, "")
        } else {
            Some(1)
        };

        if !r.issues.is_empty() {
            return Err(ConfigError { issues: r.issues });
        }

        // Every `None` below was reported as an issue above, so this only fails on a bug.
        #[allow(
            clippy::redundant_closure_call,
            reason = "stands in for an unstable try block"
        )]
        let built = (|| {
            Some(Self {
                node_env,
                database_url: database_url?.into(),
                redis_url: redis_url?.into(),
                minio: MinioConfig {
                    endpoint: minio_endpoint?,
                    port: minio_port?,
                    access_key: minio_access_key?,
                    secret_key: minio_secret_key?.into(),
                    bucket: minio_bucket?,
                    use_ssl: minio_use_ssl?,
                    region: minio_region,
                    path_style: minio_path_style,
                },
                better_auth_secret: better_auth_secret?.into(),
                better_auth_url: Url::parse(&better_auth_url?).ok()?,
                app_url: Url::parse(&app_url?).ok()?,
                trusted_origins,
                cron_secret: cron_secret?.into(),
                file_version_limit: file_version_limit?,
                default_storage_quota_mb: default_storage_quota_mb?,
                allow_signup: allow_signup?,
                google_client_id,
                google_client_secret: google_client_secret.map(Into::into),
                google_oauth_url: Url::parse(&google_oauth_url?).ok()?,
                google_api_url: Url::parse(&google_api_url?).ok()?,
                email_from,
                resend_api_key: resend_api_key.map(Into::into),
                smtp_url: smtp_url.map(Into::into),
                clamav_host,
                clamav_port: clamav_port?,
                clamav_timeout_ms: clamav_timeout_ms?,
                clamav_scan_timeout_ms: clamav_scan_timeout_ms?,
                clamav_scan_concurrency: clamav_scan_concurrency?,
                clamav_max_scan_mb: clamav_max_scan_mb?,
                clamav_strict: clamav_strict?,
                gotenberg_url,
                api_bind: api_bind?,
                internal_api_secret: internal_api_secret?.into(),
                web_internal_url: Url::parse(&web_internal_url?).ok()?,
                database_max_connections,
                rust_log,
                log_format,
                shutdown_grace_seconds: shutdown_grace_seconds?,
                worker_default_concurrency: worker_default_concurrency?,
            })
        })();
        built.ok_or_else(|| ConfigError {
            issues: vec!["(root): configuration could not be assembled".to_owned()],
        })
    }

    /// True when outgoing email is configured (share-by-email).
    #[must_use]
    pub fn email_enabled(&self) -> bool {
        self.email_from.is_some() && (self.resend_api_key.is_some() || self.smtp_url.is_some())
    }

    /// True when the optional Google Drive integration is configured.
    #[must_use]
    pub fn google_drive_enabled(&self) -> bool {
        self.google_client_id.is_some() && self.google_client_secret.is_some()
    }

    /// True when a clamd host is configured.
    #[must_use]
    pub fn clamav_enabled(&self) -> bool {
        self.clamav_host.is_some()
    }

    /// True when a Gotenberg service is configured for office previews.
    #[must_use]
    pub fn office_previews_enabled(&self) -> bool {
        self.gotenberg_url.is_some()
    }

    /// Every origin the app answers on: `APP_URL` first, then `TRUSTED_ORIGINS`, normalised
    /// to `scheme://host[:port]` (default ports dropped) and de-duplicated in order.
    #[must_use]
    pub fn app_origins(&self) -> Vec<String> {
        let extra = self.trusted_origins.as_deref().unwrap_or_default().split(',');
        let mut origins: Vec<String> = Vec::new();
        let candidates = std::iter::once(self.app_url.clone()).chain(
            extra
                .map(str::trim)
                .filter(|o| !o.is_empty())
                .filter_map(|o| Url::parse(o).ok()),
        );
        for url in candidates {
            let origin = url.origin().ascii_serialization();
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }
        origins
    }
}

/// Collects values and issues while reading variables one by one.
struct Reader<'a> {
    lookup: &'a dyn Fn(&str) -> Option<String>,
    issues: Vec<String>,
}

/// Integer targets of [`Reader::int`].
trait FromI128: Sized {
    fn from_i128(v: i128) -> Option<Self>;
}

macro_rules! from_i128 {
    ($($t:ty),*) => {$(
        impl FromI128 for $t {
            fn from_i128(v: i128) -> Option<Self> {
                Self::try_from(v).ok()
            }
        }
    )*};
}
from_i128!(u16, u32, u64);

impl Reader<'_> {
    fn issue(&mut self, name: &str, message: &str) {
        self.issues.push(format!("{name}: {message}"));
    }

    /// Raw value; `None` when unset. An empty string is a value here, as in Zod.
    fn raw(&self, name: &str) -> Option<String> {
        (self.lookup)(name)
    }

    /// Value of a variable added by the Rust migration; blank counts as unset.
    fn present(&self, name: &str) -> Option<String> {
        self.raw(name).filter(|v| !v.trim().is_empty())
    }

    /// `z.string().min(1, "is required")`.
    fn required(&mut self, name: &str) -> Option<String> {
        match self.raw(name) {
            Some(v) if !v.is_empty() => Some(v),
            _ => {
                self.issue(name, "is required");
                None
            }
        }
    }

    /// `z.string().min(n, "must be at least n characters")` (required).
    fn min_len(&mut self, name: &str, min: usize) -> Option<String> {
        match self.raw(name) {
            Some(v) if v.chars().count() >= min => Some(v),
            Some(_) => {
                self.issue(name, &format!("must be at least {min} characters"));
                None
            }
            None => {
                self.issue(name, "is required");
                None
            }
        }
    }

    /// `z.string().min(n).optional()`: unset is fine, a short value (even empty) is not.
    fn optional_min(&mut self, name: &str, min: usize) -> Option<String> {
        let v = self.raw(name)?;
        if v.chars().count() < min {
            self.issue(name, &format!("must be at least {min} characters"));
            return None;
        }
        Some(v)
    }

    /// The `z.preprocess(v => v === "" ? undefined : v, …optional())` fields: empty counts
    /// as unset.
    fn blank_as_unset(&mut self, name: &str, min: usize) -> Option<String> {
        match self.raw(name) {
            Some(v) if v.is_empty() => None,
            Some(_) => self.optional_min(name, min),
            None => None,
        }
    }

    /// `z.url({ message })` (required).
    fn url(&mut self, name: &str, message: &str) -> Option<String> {
        match self.raw(name) {
            Some(v) if Url::parse(&v).is_ok() => Some(v),
            _ => {
                self.issue(name, message);
                None
            }
        }
    }

    /// `z.coerce.number().int().min().max()` with an optional default. Coercion follows
    /// JavaScript's `Number()`: surrounding whitespace is ignored and an empty string is 0.
    /// `message` replaces the generic bound message when non-empty.
    fn int<T: FromI128>(
        &mut self,
        name: &str,
        default: Option<T>,
        min: u64,
        max: u64,
        message: &str,
    ) -> Option<T> {
        let Some(raw) = self.raw(name) else {
            if default.is_none() {
                self.issue(name, "is required");
            }
            return default;
        };
        let trimmed = raw.trim();
        let number = if trimmed.is_empty() {
            Some(0.0)
        } else {
            trimmed.parse::<f64>().ok()
        };
        let Some(number) = number.filter(|n| n.is_finite()) else {
            self.issue(name, "expected number");
            return None;
        };
        if number.fract() != 0.0 {
            self.issue(
                name,
                if message.is_empty() {
                    "must be an integer"
                } else {
                    message
                },
            );
            return None;
        }
        #[allow(
            clippy::cast_possible_truncation,
            reason = "finite integral value, bounds checked next"
        )]
        let value = number as i128;
        if value < i128::from(min) || value > i128::from(max) {
            let generic = if value < i128::from(min) {
                format!("must be at least {min}")
            } else {
                format!("must be at most {max}")
            };
            self.issue(name, if message.is_empty() { &generic } else { message });
            return None;
        }
        T::from_i128(value)
    }

    /// `z.stringbool()` with an optional default (Zod's truthy/falsy word lists).
    fn bool(&mut self, name: &str, default: Option<bool>) -> Option<bool> {
        let Some(raw) = self.raw(name) else {
            return default;
        };
        match raw.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" | "y" | "enabled" => Some(true),
            "false" | "0" | "no" | "off" | "n" | "disabled" => Some(false),
            _ => {
                self.issue(name, "must be a boolean (true/false)");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use secrecy::ExposeSecret;

    fn minimal() -> HashMap<String, String> {
        [
            ("DATABASE_URL", "postgres://u:dbpass-value@localhost:5432/db"),
            ("REDIS_URL", "redis://localhost:6379"),
            ("MINIO_ENDPOINT", "localhost"),
            ("MINIO_PORT", "9000"),
            ("MINIO_ACCESS_KEY", "access"),
            ("MINIO_SECRET_KEY", "minio-secret-value"),
            ("MINIO_BUCKET", "anticloud"),
            ("BETTER_AUTH_SECRET", "better-auth-secret-value-0123456789abcdef"),
            ("BETTER_AUTH_URL", "http://localhost:3070"),
            ("APP_URL", "http://localhost:3070"),
            ("CRON_SECRET", "cron-secret-value-0123"),
            ("INTERNAL_API_SECRET", "internal-secret-value-0123456789abcdef"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect()
    }

    fn with(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        let mut map = minimal();
        for (k, v) in pairs {
            map.insert((*k).to_owned(), (*v).to_owned());
        }
        map
    }

    #[test]
    fn minimal_env_passes_with_defaults() {
        let config = Config::from_map(&minimal()).unwrap();
        assert_eq!(config.node_env, NodeEnv::Development);
        assert_eq!(config.log_format, LogFormat::Pretty);
        assert_eq!(config.file_version_limit, 20);
        assert_eq!(config.clamav_port, 3310);
        assert!(config.allow_signup && config.clamav_strict && !config.minio.use_ssl);
        assert_eq!(config.api_bind.to_string(), "0.0.0.0:8080");
        assert_eq!(
            config.web_internal_url.as_str(),
            "http://anticloud-production:3000/"
        );
        assert_eq!(config.shutdown_grace_seconds, 30);
        assert_eq!(config.worker_default_concurrency, 1);
        assert_eq!(config.database_max_connections, None);
        assert!(!config.email_enabled() && !config.google_drive_enabled() && !config.clamav_enabled());
        assert_eq!(config.minio.endpoint_url(), "http://localhost:9000");
        assert!(config.minio.path_style());
    }

    #[test]
    fn reports_every_problem_at_once() {
        let mut map = with(&[("BETTER_AUTH_SECRET", "too-short")]);
        map.remove("DATABASE_URL");
        let err = Config::from_map(&map).unwrap_err();
        assert_eq!(
            err.issues,
            vec![
                "DATABASE_URL: must be a valid postgres connection URL".to_owned(),
                "BETTER_AUTH_SECRET: must be at least 32 characters".to_owned(),
            ]
        );
        let rendered = err.to_string();
        assert!(rendered.contains("  - DATABASE_URL:") && rendered.contains("  - BETTER_AUTH_SECRET:"));
    }

    #[test]
    fn empty_google_client_id_counts_as_unset() {
        let config =
            Config::from_map(&with(&[("GOOGLE_CLIENT_ID", ""), ("GOOGLE_CLIENT_SECRET", "")])).unwrap();
        assert!(config.google_client_id.is_none() && !config.google_drive_enabled());
    }

    #[test]
    fn google_pair_must_be_set_together() {
        let err =
            Config::from_map(&with(&[("GOOGLE_CLIENT_ID", "id"), ("GOOGLE_CLIENT_SECRET", "")])).unwrap_err();
        assert_eq!(
            err.issues,
            vec!["GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together"]
        );
    }

    #[test]
    fn google_endpoints_default_to_google_and_accept_overrides() {
        let config = Config::from_map(&with(&[("GOOGLE_OAUTH_URL", ""), ("GOOGLE_API_URL", "")])).unwrap();
        assert_eq!(config.google_oauth_url.as_str(), "https://oauth2.googleapis.com/");
        assert_eq!(config.google_api_url.as_str(), "https://www.googleapis.com/");
        let config = Config::from_map(&with(&[("GOOGLE_API_URL", "http://127.0.0.1:9000")])).unwrap();
        assert_eq!(config.google_api_url.as_str(), "http://127.0.0.1:9000/");
        let err = Config::from_map(&with(&[("GOOGLE_OAUTH_URL", "nope")])).unwrap_err();
        assert_eq!(err.issues, vec!["GOOGLE_OAUTH_URL: must be a valid URL"]);
    }

    #[test]
    fn app_origins_are_normalised_and_deduplicated() {
        let config = Config::from_map(&with(&[
            ("APP_URL", "http://192.168.8.9:3070/some/path"),
            (
                "TRUSTED_ORIGINS",
                " https://cloud.example.com/ , http://192.168.8.9:3070,,https://cloud.example.com:443",
            ),
        ]))
        .unwrap();
        assert_eq!(
            config.app_origins(),
            vec!["http://192.168.8.9:3070", "https://cloud.example.com"]
        );
    }

    #[test]
    fn rejects_invalid_values_like_zod() {
        let err = Config::from_map(&with(&[
            ("MINIO_PORT", "70000"),
            ("CLAMAV_SCAN_CONCURRENCY", "2.5"),
            ("ALLOW_SIGNUP", "maybe"),
            ("SMTP_URL", "http://mail.example.com"),
            ("TRUSTED_ORIGINS", "https://ok.example.com,not a url"),
            ("INTERNAL_API_SECRET", "short"),
            ("NODE_ENV", "staging"),
        ]))
        .unwrap_err();
        assert_eq!(err.issues.len(), 7, "{:?}", err.issues);
    }

    #[test]
    fn coerces_numbers_and_booleans_like_javascript() {
        let config = Config::from_map(&with(&[
            ("FILE_VERSION_LIMIT", ""),
            ("MINIO_USE_SSL", " Yes "),
            ("NODE_ENV", "production"),
            ("DATABASE_MAX_CONNECTIONS", "5"),
            ("LOG_FORMAT", ""),
            ("SHUTDOWN_GRACE_SECONDS", " "),
        ]))
        .unwrap();
        assert_eq!(config.file_version_limit, 0);
        assert!(config.minio.use_ssl);
        assert_eq!(config.log_format, LogFormat::Json);
        assert_eq!(config.database_max_connections, Some(5));
        assert_eq!(config.shutdown_grace_seconds, 30);
    }

    #[test]
    fn debug_output_never_contains_secret_values() {
        let config = Config::from_map(&with(&[
            ("GOOGLE_CLIENT_ID", "google-id"),
            ("GOOGLE_CLIENT_SECRET", "google-secret-value"),
            ("RESEND_API_KEY", "resend-key-value"),
            ("SMTP_URL", "smtps://user:smtp-pass-value@smtp.example.com:465"),
        ]))
        .unwrap();
        let debug = format!("{config:?}");
        for secret in [
            "dbpass-value",
            "minio-secret-value",
            "better-auth-secret-value",
            "cron-secret-value",
            "internal-secret-value",
            "google-secret-value",
            "resend-key-value",
            "smtp-pass-value",
        ] {
            assert!(!debug.contains(secret), "Debug leaked {secret}");
        }
        assert_eq!(
            config.better_auth_secret.expose_secret(),
            "better-auth-secret-value-0123456789abcdef"
        );
    }
}
