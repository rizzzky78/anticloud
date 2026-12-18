//! Trusted client address resolution (R2.3; port of `lib/client-ip.ts`).
//!
//! The API is reachable only from the Caddy gateway and Next.js on the private network, and
//! Caddy always overwrites `X-Client-IP` with its trusted `{client_ip}` (R2.4). So the header
//! is the client address, and the TS "last X-Forwarded-For hop" rule is not ported: behind
//! Caddy that hop would be Caddy itself.

/// Header carrying the trusted client address (`CLIENT_IP_HEADER`).
pub const CLIENT_IP_HEADER: &str = "x-client-ip";
/// Address used when the header is missing or empty.
pub const UNKNOWN_IP: &str = "unknown";

/// Client address from the `X-Client-IP` value, or `"unknown"` (`clientIpFrom`).
#[must_use]
pub fn client_ip_from(header: Option<&str>) -> String {
    header
        .map(str::trim)
        .filter(|ip| !ip.is_empty())
        .unwrap_or(UNKNOWN_IP)
        .to_owned()
}

/// The address for an audit row: `None` instead of `"unknown"` (`auditIpFrom`).
#[must_use]
pub fn audit_ip(ip: &str) -> Option<&str> {
    (ip != UNKNOWN_IP).then_some(ip)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_like_client_ip_from() {
        assert_eq!(client_ip_from(Some("203.0.113.7")), "203.0.113.7");
        assert_eq!(client_ip_from(Some(" 2001:db8::1 ")), "2001:db8::1");
        assert_eq!(client_ip_from(Some("")), "unknown");
        assert_eq!(client_ip_from(None), "unknown");
        assert_eq!(audit_ip("unknown"), None);
        assert_eq!(audit_ip("203.0.113.7"), Some("203.0.113.7"));
    }
}
