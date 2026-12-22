//! Prometheus metrics exposition (R8.4; port of `app/api/metrics/route.ts`).
//!
//! Same metric names, types, help texts and line layout as the TS route, so dashboards and
//! alerts keep working across the cutover. Counters come from the Redis `metrics:*` keys that
//! both stacks increment; gauges are read at scrape time (queue depth, scan status counts,
//! clamd reachability).

use std::fmt::Write as _;
use std::time::Duration;

use crate::clamav::{ClamdConfig, ping};
use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::jobs::JobQueue;
use crate::model::ScanStatus;
use crate::ops::counter;

/// `Content-Type` of the exposition (Prometheus text format 0.0.4).
pub const CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// Every value of one scrape.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MetricsSnapshot {
    /// `metrics:http_requests_total`.
    pub http_requests: i64,
    /// `metrics:http_errors_total`.
    pub http_errors: i64,
    /// `metrics:cache_hits_total`.
    pub cache_hits: i64,
    /// `metrics:cache_misses_total`.
    pub cache_misses: i64,
    /// `metrics:job_failures_total`.
    pub job_failures: i64,
    /// Ids waiting in the ready queues.
    pub queue_depth: u64,
    /// Files whose content is `PENDING`.
    pub scan_pending: i64,
    /// Files whose content is `INFECTED`.
    pub infected: i64,
    /// Files whose last scan `FAILED`.
    pub scan_failed: i64,
    /// clamd answered `PING`; `None` while scanning is off (the gauge is then omitted).
    pub clamav_up: Option<bool>,
}

/// Append one `# HELP` / `# TYPE` / value block.
fn block(out: &mut String, name: &str, kind: &str, help: &str, value: impl std::fmt::Display) {
    if !out.is_empty() {
        out.push('\n');
    }
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} {kind}");
    let _ = writeln!(out, "{name} {value}");
}

/// The exposition text, byte-for-byte the layout the TS route produces.
#[must_use]
pub fn exposition(s: &MetricsSnapshot) -> String {
    let mut out = String::new();
    block(
        &mut out,
        "anticloud_http_requests_total",
        "counter",
        "Total number of HTTP requests processed",
        s.http_requests,
    );
    block(
        &mut out,
        "anticloud_http_errors_total",
        "counter",
        "Total number of HTTP errors (status >= 400)",
        s.http_errors,
    );
    block(
        &mut out,
        "anticloud_cache_hits_total",
        "counter",
        "Total number of cache hits",
        s.cache_hits,
    );
    block(
        &mut out,
        "anticloud_cache_misses_total",
        "counter",
        "Total number of cache misses",
        s.cache_misses,
    );
    block(
        &mut out,
        "anticloud_job_failures_total",
        "counter",
        "Total number of background job execution failures",
        s.job_failures,
    );
    block(
        &mut out,
        "anticloud_job_queue_depth",
        "gauge",
        "Current number of jobs in the Redis queue",
        s.queue_depth,
    );
    block(
        &mut out,
        "anticloud_files_scan_pending",
        "gauge",
        "Files whose current content awaits an antivirus verdict",
        s.scan_pending,
    );
    block(
        &mut out,
        "anticloud_files_infected",
        "gauge",
        "Files whose current content was flagged by the antivirus scanner",
        s.infected,
    );
    block(
        &mut out,
        "anticloud_files_scan_failed",
        "gauge",
        "Files whose last antivirus scan failed",
        s.scan_failed,
    );
    if let Some(up) = s.clamav_up {
        block(
            &mut out,
            "anticloud_clamav_up",
            "gauge",
            "Whether clamd answered a PING (1) or not (0)",
            u8::from(up),
        );
    }
    out
}

/// clamd settings from the config, when scanning is on.
fn clamd(ctx: &Ctx) -> Option<ClamdConfig> {
    let config = &ctx.config;
    config.clamav_host.clone().map(|host| ClamdConfig {
        host,
        port: config.clamav_port,
        idle_timeout: Duration::from_millis(config.clamav_timeout_ms),
        scan_timeout: Duration::from_millis(config.clamav_scan_timeout_ms),
    })
}

/// Read every value of one scrape. Any Redis or database failure fails the scrape, as in TS.
pub async fn collect(ctx: &Ctx) -> AppResult<MetricsSnapshot> {
    let scan_counts = sqlx::query!(
        r#"SELECT "scanStatus" AS "status: ScanStatus", COUNT(*) AS "count!" FROM file GROUP BY 1"#
    )
    .fetch_all(&ctx.db);
    let depth = async {
        JobQueue::new(ctx.db.clone(), ctx.redis.clone())
            .queue_depth()
            .await
    };
    let clamav = async {
        match clamd(ctx) {
            Some(config) => Some(ping(&config).await),
            None => None,
        }
    };
    let (scan_counts, queue_depth, clamav_up) = tokio::join!(scan_counts, depth, clamav);
    let scan_counts = scan_counts?;
    let with_status = |status: ScanStatus| {
        scan_counts
            .iter()
            .find(|row| row.status == Some(status))
            .map_or(0, |row| row.count)
    };
    Ok(MetricsSnapshot {
        http_requests: counter(&ctx.redis, "metrics:http_requests_total").await?,
        http_errors: counter(&ctx.redis, "metrics:http_errors_total").await?,
        cache_hits: counter(&ctx.redis, "metrics:cache_hits_total").await?,
        cache_misses: counter(&ctx.redis, "metrics:cache_misses_total").await?,
        job_failures: counter(&ctx.redis, "metrics:job_failures_total").await?,
        queue_depth: queue_depth?,
        scan_pending: with_status(ScanStatus::Pending),
        infected: with_status(ScanStatus::Infected),
        scan_failed: with_status(ScanStatus::Failed),
        clamav_up,
    })
}

/// One scrape, rendered.
pub async fn render(ctx: &Ctx) -> AppResult<String> {
    Ok(exposition(&collect(ctx).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `(name, type, help)` of every `# TYPE` line, in order, from exposition text or from the
    /// TS route source (where the lines sit inside template literals).
    fn declared(text: &str) -> Vec<(String, String, String)> {
        let lines: Vec<&str> = text
            .lines()
            .filter_map(|l| {
                let start = l.find("# ")?;
                Some(l[start..].trim_end().trim_end_matches(['`', ',']))
            })
            .collect();
        let mut out = Vec::new();
        for pair in lines.windows(2) {
            if let (Some(help), Some(kind)) =
                (pair[0].strip_prefix("# HELP "), pair[1].strip_prefix("# TYPE "))
            {
                let (name, help) = help.split_once(' ').unwrap_or((help, ""));
                let (type_name, kind) = kind.split_once(' ').unwrap_or((kind, ""));
                assert_eq!(name, type_name, "HELP and TYPE disagree");
                out.push((name.to_owned(), kind.to_owned(), help.to_owned()));
            }
        }
        out
    }

    /// The `# HELP` / `# TYPE` pairs of the deleted `app/api/metrics/route.ts`, in its order.
    const TS_ROUTE: &str = "\
# HELP anticloud_http_requests_total Total number of HTTP requests processed
# TYPE anticloud_http_requests_total counter
# HELP anticloud_http_errors_total Total number of HTTP errors (status >= 400)
# TYPE anticloud_http_errors_total counter
# HELP anticloud_cache_hits_total Total number of cache hits
# TYPE anticloud_cache_hits_total counter
# HELP anticloud_cache_misses_total Total number of cache misses
# TYPE anticloud_cache_misses_total counter
# HELP anticloud_job_failures_total Total number of background job execution failures
# TYPE anticloud_job_failures_total counter
# HELP anticloud_job_queue_depth Current number of jobs in the Redis queue
# TYPE anticloud_job_queue_depth gauge
# HELP anticloud_files_scan_pending Files whose current content awaits an antivirus verdict
# TYPE anticloud_files_scan_pending gauge
# HELP anticloud_files_infected Files whose current content was flagged by the antivirus scanner
# TYPE anticloud_files_infected gauge
# HELP anticloud_files_scan_failed Files whose last antivirus scan failed
# TYPE anticloud_files_scan_failed gauge
# HELP anticloud_clamav_up Whether clamd answered a PING (1) or not (0)
# TYPE anticloud_clamav_up gauge
";

    #[test]
    fn names_types_and_help_match_the_typescript_route() {
        let ts = declared(TS_ROUTE);
        let rust = declared(&exposition(&MetricsSnapshot {
            clamav_up: Some(true),
            ..MetricsSnapshot::default()
        }));
        assert_eq!(ts.len(), 10, "the TS route declares 10 metrics: {ts:?}");
        assert_eq!(rust, ts);
    }

    #[test]
    fn renders_values_and_omits_clamav_when_scanning_is_off() {
        let text = exposition(&MetricsSnapshot {
            http_requests: 12,
            queue_depth: 3,
            infected: 1,
            ..MetricsSnapshot::default()
        });
        assert!(text.starts_with(
            "# HELP anticloud_http_requests_total Total number of HTTP requests processed\n\
             # TYPE anticloud_http_requests_total counter\n\
             anticloud_http_requests_total 12\n\n"
        ));
        assert!(text.contains("\nanticloud_job_queue_depth 3\n"));
        assert!(text.contains("\nanticloud_files_infected 1\n"));
        assert!(!text.contains("clamav"));
        assert!(text.ends_with("anticloud_files_scan_failed 0\n"));
        let up = exposition(&MetricsSnapshot {
            clamav_up: Some(false),
            ..MetricsSnapshot::default()
        });
        assert!(up.ends_with("\nanticloud_clamav_up 0\n"));
    }
}
