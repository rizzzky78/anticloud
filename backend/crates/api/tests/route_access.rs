//! G7 guard (`RUST_MIGRATION.md` §7.9, §12.2): every route makes an explicit access decision.
//!
//! A handler decides access through an auth extractor in its signature (`CurrentUser`,
//! `MaybeUser` with a service-level check, `RequireRole`, `FileAccess`, `CronSecret`). The few
//! routes that take none are public by design and listed below with their reason, so a new
//! unauthenticated route fails this test until someone writes down why it is public.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::BTreeSet;
use std::path::Path;

const METHODS: [&str; 5] = ["get", "post", "put", "patch", "delete"];

/// Extractors that resolve the caller or a machine credential.
const AUTH_EXTRACTORS: [&str; 5] = [
    "CurrentUser",
    "MaybeUser",
    "RequireRole",
    "FileAccess",
    "CronSecret",
];

/// Routes without an auth extractor, and why that is safe.
const PUBLIC_ROUTES: [(&str, &str); 10] = [
    ("GET /healthz", "liveness probe, no data"),
    ("GET /api/health", "liveness alias of /healthz, no data"),
    ("GET /readyz", "readiness probe, dependency status only"),
    (
        "GET /api/files/p/{token}",
        "permanent URL: the HMAC-checked token is the credential",
    ),
    (
        "GET /api/v1/public/share/{token}",
        "share link landing: the token plus its password/OTP/view gates",
    ),
    ("POST /api/s/{token}/open", "share link gate: token, rate-limited"),
    (
        "POST /api/s/{token}/otp",
        "share link OTP request: token, rate-limited",
    ),
    (
        "GET /api/s/{token}",
        "share link content: token plus grant cookie",
    ),
    (
        "GET /api/s/{token}/zip",
        "share link folder ZIP: token plus grant cookie",
    ),
    (
        "POST /api/s/{token}/upload",
        "share link upload: token with upload permission plus grant cookie",
    ),
];

/// Text up to the parenthesis closing an already opened call.
fn balanced(rest: &str) -> &str {
    let mut depth = 1;
    for (i, c) in rest.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return &rest[..i];
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced parenthesis");
}

/// Handlers passed to the method router `name(handler)` inside one `.route(…)` call.
fn handlers<'a>(args: &'a str, name: &str) -> Vec<&'a str> {
    args.match_indices(&format!("{name}("))
        .filter(|(i, _)| {
            !args[..*i]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_alphanumeric() || c == '_')
        })
        .map(|(i, m)| {
            let inner = balanced(&args[i + m.len()..]).trim();
            inner.rsplit("::").next().unwrap_or(inner)
        })
        .collect()
}

/// The parameter list of `fn handler` in `source`.
fn signature<'a>(source: &'a str, handler: &str) -> &'a str {
    let start = [format!("fn {handler}("), format!("fn {handler}<")]
        .iter()
        .find_map(|needle| source.find(needle.as_str()))
        .unwrap_or_else(|| panic!("handler {handler} not found"));
    let open = start + source[start..].find('(').unwrap() + 1;
    balanced(&source[open..])
}

/// `METHOD path` of every route whose handler takes no auth extractor.
fn routes_without_auth() -> (usize, BTreeSet<String>) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/routes");
    let mut total = 0;
    let mut open = BTreeSet::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let source = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        for (i, m) in source.match_indices(".route(") {
            let args = balanced(&source[i + m.len()..]);
            let path = args.split('"').nth(1).unwrap();
            for method in METHODS {
                for handler in handlers(args, method) {
                    total += 1;
                    let params = signature(&source, handler);
                    if !AUTH_EXTRACTORS.iter().any(|name| params.contains(name)) {
                        open.insert(format!("{} {path}", method.to_uppercase()));
                    }
                }
            }
        }
    }
    (total, open)
}

#[test]
fn every_route_without_an_auth_extractor_is_listed_as_public() {
    let (total, open) = routes_without_auth();
    assert!(
        total > 100,
        "only {total} routes found: the route parser is broken"
    );
    let listed: BTreeSet<String> = PUBLIC_ROUTES
        .iter()
        .map(|(route, _)| (*route).to_owned())
        .collect();
    let unlisted: Vec<_> = open.difference(&listed).collect();
    assert!(
        unlisted.is_empty(),
        "routes without an auth extractor; add one, or list the route in PUBLIC_ROUTES with its reason: {unlisted:?}"
    );
    let stale: Vec<_> = listed.difference(&open).collect();
    assert!(
        stale.is_empty(),
        "PUBLIC_ROUTES entries that now have an extractor or are gone: {stale:?}"
    );
}
