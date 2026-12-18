//! Share-link access log and owner notifications (`recordShareAccess`, `coarseIp`,
//! `coarseUserAgent` in `lib/share-links.ts`).

use sqlx::PgPool;

use super::resolve::ResolvedLink;
use crate::crypto::hash_share_token;
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::ShareAccessEvent;
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::redis::RedisHandle;

/// Same (link, event, network, detail) within this window is logged once.
const ACCESS_DEDUPE_SECONDS: u64 = 10 * 60;
/// At most one "link opened" notification per link in this window.
const OPEN_NOTIFY_SECONDS: u64 = 15 * 60;
/// Stored detail length, in UTF-16 units like the TS `slice(0, 200)`.
const DETAIL_MAX_UTF16: usize = 200;

/// The client address truncated to its network: IPv4 /24, IPv6 /48 (`coarseIp`).
#[must_use]
pub fn coarse_ip(raw: &str) -> Option<String> {
    let ip = raw.trim();
    if ip.is_empty() {
        return None;
    }
    let v4 = if ip.len() >= 7 && ip[..7].eq_ignore_ascii_case("::ffff:") {
        &ip[7..]
    } else {
        ip
    };
    let octets: Vec<&str> = v4.split('.').collect();
    if octets.len() == 4
        && octets
            .iter()
            .all(|o| (1..=3).contains(&o.len()) && o.bytes().all(|b| b.is_ascii_digit()))
    {
        return Some(format!("{}.{}.{}.0/24", octets[0], octets[1], octets[2]));
    }
    if ip.contains(':') {
        let head = ip.split("::").next().unwrap_or_default();
        let groups: Vec<&str> = head.split(':').filter(|g| !g.is_empty()).take(3).collect();
        let joined = if groups.is_empty() {
            "0".to_owned()
        } else {
            groups.join(":")
        };
        return Some(format!("{joined}::/48"));
    }
    None
}

/// Browser and OS only, never the full string (`coarseUserAgent`).
#[must_use]
pub fn coarse_user_agent(ua: Option<&str>) -> Option<String> {
    let ua = ua.filter(|ua| !ua.is_empty())?;
    let lower = ua.to_ascii_lowercase();
    let browser = if ua.contains("Edg/") {
        "Edge"
    } else if ua.contains("OPR/") {
        "Opera"
    } else if ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Chrome/") {
        "Chrome"
    } else if ua.contains("Safari/") {
        "Safari"
    } else if ["curl", "wget", "python", "bot", "spider", "crawl"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        "Bot / script"
    } else {
        "Other"
    };
    let os = if ua.contains("Android") {
        Some("Android")
    } else if ["iPhone", "iPad", "iPod"].iter().any(|d| ua.contains(d)) {
        Some("iOS")
    } else if ua.contains("Windows") {
        Some("Windows")
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        Some("macOS")
    } else if ua.contains("Linux") {
        Some("Linux")
    } else {
        None
    };
    Some(os.map_or_else(|| browser.to_owned(), |os| format!("{browser} on {os}")))
}

/// The first `max` UTF-16 units of `s` (JS `slice(0, max)`); a cut surrogate pair becomes
/// U+FFFD, which is what the TS string turns into once stored.
pub(crate) fn truncate_utf16(s: &str, max: usize) -> String {
    let mut out = String::with_capacity(s.len().min(max * 4));
    let mut units = 0;
    for c in s.chars() {
        let width = c.len_utf16();
        if units + width > max {
            if units < max {
                out.push('\u{fffd}');
            }
            break;
        }
        out.push(c);
        units += width;
    }
    out
}

const fn event_name(event: ShareAccessEvent) -> &'static str {
    match event {
        ShareAccessEvent::View => "VIEW",
        ShareAccessEvent::Download => "DOWNLOAD",
        ShareAccessEvent::Upload => "UPLOAD",
    }
}

/// `SET key 1 EX ttl NX`: true when this call created the key.
async fn set_once(redis: &RedisHandle, key: &str, ttl: u64) -> AppResult<bool> {
    let created: Option<String> = ::redis::cmd("SET")
        .arg(key)
        .arg("1")
        .arg("EX")
        .arg(ttl)
        .arg("NX")
        .query_async(&mut redis.conn())
        .await
        .map_err(AppError::internal)?;
    Ok(created.is_some())
}

/// One access to record.
#[derive(Debug, Clone, Copy)]
pub struct AccessRecord<'a> {
    /// What happened.
    pub event: ShareAccessEvent,
    /// File name for folder/request events, `None` otherwise.
    pub detail: Option<&'a str>,
    /// Also count a fresh view (ungated links; gated ones count when opened).
    pub count_view: bool,
    /// Trusted client address (`ClientIp`).
    pub ip: &'a str,
    /// Raw `User-Agent` header.
    pub user_agent: Option<&'a str>,
}

/// Log one access of a link and tell its creator (`recordShareAccess`).
///
/// Repeats of the same event from the same network with the same detail within ten
/// minutes are collapsed, so refreshes cannot flood the log or the owner's notifications.
/// Never fails: analytics must not break the visitor's request.
pub async fn record_share_access(
    db: &PgPool,
    redis: &RedisHandle,
    resolved: &ResolvedLink,
    access: AccessRecord<'_>,
) {
    if let Err(err) = try_record_share_access(db, redis, resolved, access).await {
        tracing::error!(error = ?err.source_error(), link_id = %resolved.link.id, "share access not recorded");
    }
}

async fn try_record_share_access(
    db: &PgPool,
    redis: &RedisHandle,
    resolved: &ResolvedLink,
    access: AccessRecord<'_>,
) -> AppResult<()> {
    let link = &resolved.link;
    let ip = coarse_ip(access.ip);
    let user_agent = coarse_user_agent(access.user_agent);
    let detail = access
        .detail
        .filter(|d| !d.is_empty())
        .map(|d| truncate_utf16(d, DETAIL_MAX_UTF16));
    let event = event_name(access.event);

    let seen_key = format!(
        "share:seen:{}:{event}:{}:{}",
        link.id,
        ip.as_deref().unwrap_or("?"),
        hash_share_token(detail.as_deref().unwrap_or_default())
    );
    let fresh = set_once(redis, &seen_key, ACCESS_DEDUPE_SECONDS).await?;
    if access.event != ShareAccessEvent::Upload && !fresh {
        return Ok(());
    }

    sqlx::query!(
        r#"INSERT INTO share_link_access (id, "linkId", event, ip, "userAgent", detail)
        VALUES ($1, $2, $3, $4, $5, $6)"#,
        new_cuid(),
        link.id,
        access.event as ShareAccessEvent,
        ip,
        user_agent,
        detail
    )
    .execute(db)
    .await?;
    if access.event == ShareAccessEvent::View {
        sqlx::query!(
            r#"UPDATE share_link SET "lastAccessAt" = $2,
                "viewCount" = "viewCount" + CASE WHEN $3 THEN 1 ELSE 0 END
            WHERE id = $1"#,
            link.id,
            chrono::Utc::now().naive_utc(),
            access.count_view
        )
        .execute(db)
        .await?;
    }

    let owner = link
        .created_by_id
        .as_deref()
        .or_else(|| resolved.file.as_ref().and_then(|f| f.owner_id.as_deref()));
    let Some(owner) = owner else {
        return Ok(());
    };
    let target = resolved.target_name();
    match access.event {
        ShareAccessEvent::Upload => {
            let via = link
                .label
                .as_deref()
                .map_or_else(|| "link".to_owned(), |l| format!("\"{l}\""));
            let message = format!(
                "\"{}\" was uploaded to \"{target}\" through your file request {via}",
                detail.as_deref().unwrap_or("A file")
            );
            let input = NotifyInput {
                kind: NotificationKind::Share,
                message: &message,
                file_id: None,
            };
            notify(db, redis, [owner], &input).await
        }
        ShareAccessEvent::View => {
            if !set_once(redis, &format!("share:notify:{}", link.id), OPEN_NOTIFY_SECONDS).await? {
                return Ok(());
            }
            let name = link
                .label
                .as_deref()
                .map_or_else(|| format!("for \"{target}\""), |l| format!("\"{l}\""));
            let who = link
                .recipient_email
                .as_deref()
                .map_or_else(String::new, |e| format!(" by {e}"));
            let agent = user_agent
                .as_deref()
                .map_or_else(String::new, |ua| format!(" ({ua})"));
            let message = format!("Your share link {name} was opened{who}{agent}");
            let input = NotifyInput {
                kind: NotificationKind::Share,
                message: &message,
                file_id: link.file_id.as_deref(),
            };
            notify(db, redis, [owner], &input).await
        }
        ShareAccessEvent::Download => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coarse_ip_matches_typescript() {
        assert_eq!(coarse_ip("203.0.113.77").as_deref(), Some("203.0.113.0/24"));
        assert_eq!(coarse_ip("::FFFF:10.1.2.3").as_deref(), Some("10.1.2.0/24"));
        assert_eq!(
            coarse_ip("2001:db8:85a3:8d3:1319::1").as_deref(),
            Some("2001:db8:85a3::/48")
        );
        assert_eq!(coarse_ip("::1").as_deref(), Some("0::/48"));
        assert_eq!(coarse_ip("unknown"), None);
        assert_eq!(coarse_ip("  "), None);
        assert_eq!(coarse_ip("1234.1.1.1"), None);
    }

    #[test]
    fn coarse_user_agent_matches_typescript() {
        let chrome_win =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
        assert_eq!(
            coarse_user_agent(Some(chrome_win)).as_deref(),
            Some("Chrome on Windows")
        );
        let edge = "Mozilla/5.0 (Macintosh) Chrome/120 Safari/537.36 Edg/120.0";
        assert_eq!(coarse_user_agent(Some(edge)).as_deref(), Some("Edge on macOS"));
        let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Safari/604.1";
        assert_eq!(coarse_user_agent(Some(iphone)).as_deref(), Some("Safari on iOS"));
        assert_eq!(
            coarse_user_agent(Some("curl/8.4.0")).as_deref(),
            Some("Bot / script")
        );
        assert_eq!(
            coarse_user_agent(Some("Googlebot/2.1 (Linux)")).as_deref(),
            Some("Bot / script on Linux")
        );
        assert_eq!(coarse_user_agent(Some("Something")).as_deref(), Some("Other"));
        assert_eq!(coarse_user_agent(None), None);
    }

    #[test]
    fn truncates_like_js_slice() {
        assert_eq!(truncate_utf16("abcdef", 3), "abc");
        assert_eq!(truncate_utf16("a😀b", 2), "a\u{fffd}");
        assert_eq!(truncate_utf16("a😀b", 3), "a😀");
    }
}
