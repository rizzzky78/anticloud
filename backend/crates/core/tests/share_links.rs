//! R7.4 / R7.5 acceptance against a fresh `#[sqlx::test]` database, the dev Redis and MinIO:
//! links made by TypeScript resolve in Rust (and Rust's in TS, through the shared fixture
//! secret), TS grant cookies are accepted, regenerating kills the old URL and grant, password
//! and OTP gates (lockout after 5 wrong codes), and folder ZIPs stream only servable files.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::grant_cookie_value;
use anticloud_core::ctx::Ctx;
use anticloud_core::model::{Role, ShareLinkKind};
use anticloud_core::scan::ScanPolicy;
use anticloud_core::session::AuthUser;
use anticloud_core::share_links::{
    ControlsInput, CreateLinkInput, CreateTarget, OpenInput, OtpCheck, PageQuery, Refusal,
    RequestUploadHeaders, ShareLinkFailure, Visitor, create_share_link, issue_share_otp,
    list_folder_link_dir, open_share_link, public_share_view, regenerate_share_link, request_upload,
    resolve_share_link, share_access, shared_file_bytes, shared_folder_zip, verify_share_otp,
};
use futures::StreamExt as _;
use serde::Deserialize;
use sqlx::PgPool;

/// Same key as `tests/helpers/generate-rust-fixtures.ts`, so TS-made tokens verify here.
const FIXTURE_SECRET: &str = "anticloud-rust-fixture-secret-0123456789abcdef";
const ORIGIN: &str = "http://localhost:3070";

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

/// A `Ctx` on the test database, the dev Redis and a fresh MinIO bucket.
async fn ctx(db: PgPool) -> Ctx {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT")),
        ("MINIO_PORT", env("TEST_MINIO_PORT")),
        ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY")),
        ("MINIO_SECRET_KEY", env("TEST_MINIO_SECRET_KEY")),
        (
            "MINIO_BUCKET",
            format!("anticloud-test-{}", uuid::Uuid::new_v4().simple()),
        ),
        ("BETTER_AUTH_SECRET", FIXTURE_SECRET.to_owned()),
        ("BETTER_AUTH_URL", ORIGIN.to_owned()),
        ("APP_URL", ORIGIN.to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123".to_owned()),
        (
            "INTERNAL_API_SECRET",
            "test-internal-secret-0123456789abcdef".to_owned(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    let ctx = Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap();
    ctx.storage.ensure_bucket().await.unwrap();
    Ctx { db, ..ctx }
}

async fn drop_bucket(ctx: &Ctx) {
    let listed = ctx
        .storage
        .client()
        .list_objects_v2()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
    let keys: Vec<String> = listed
        .contents()
        .iter()
        .filter_map(|o| o.key().map(str::to_owned))
        .collect();
    if !keys.is_empty() {
        ctx.storage.remove_many(&keys).await.unwrap();
    }
    ctx.storage
        .client()
        .delete_bucket()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
}

async fn user(db: &PgPool, role: Role) -> AuthUser {
    let id = anticloud_core::ids::new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email, role, "updatedAt") VALUES ($1, 'Owner', $1 || '@x.io', $2, now())"#)
        .bind(&id)
        .bind(role)
        .execute(db)
        .await
        .unwrap();
    AuthUser {
        id,
        role,
        name: "Owner".into(),
        email: "owner@x.io".into(),
        username: None,
        image: None,
        session_id: "s".into(),
    }
}

async fn file(db: &PgPool, owner: &str, folder: &str, name: &str, key: &str, scan: Option<&str>) -> String {
    let id = anticloud_core::ids::new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size,
            "scanStatus", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, 'text/plain', 5, $6::"ScanStatus", now())"#,
    )
    .bind(&id)
    .bind(owner)
    .bind(name)
    .bind(folder)
    .bind(key)
    .bind(scan)
    .execute(db)
    .await
    .unwrap();
    id
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    share_tokens: Vec<FixtureToken>,
    grant_cookies: Vec<FixtureGrant>,
}

#[derive(Deserialize)]
struct FixtureToken {
    nonce: String,
    token: String,
    hash: String,
}

#[derive(Deserialize)]
struct FixtureGrant {
    id: String,
    token: String,
    name: String,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../../../fixtures/crypto.json")).unwrap()
}

fn visitor(cookies: &str) -> Visitor<'_> {
    Visitor {
        ip: "203.0.113.9",
        user_agent: Some("Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0"),
        cookies,
    }
}

fn file_link(file_id: &str, controls: ControlsInput) -> CreateLinkInput {
    CreateLinkInput {
        target: CreateTarget::File(file_id.to_owned()),
        controls,
    }
}

fn url_token(url: &str) -> String {
    url.rsplit('/').next().unwrap().to_owned()
}

#[sqlx::test(migrations = "../../migrations")]
async fn links_made_by_typescript_work_in_rust(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Viewer).await;
    let file_id = file(&ctx.db, &owner.id, "/", "a.txt", "k-a", Some("CLEAN")).await;
    let fx = fixture();
    let (token, grant) = (&fx.share_tokens[0], &fx.grant_cookies[0]);
    assert_eq!(grant.token, token.hash);
    sqlx::query(
        r#"INSERT INTO share_link (id, kind, "fileId", token, "tokenNonce", "maxViews", "createdById")
        VALUES ($1, 'FILE', $2, $3, $4, 1, $5)"#,
    )
    .bind(&grant.id)
    .bind(&file_id)
    .bind(&token.hash)
    .bind(&token.nonce)
    .bind(&owner.id)
    .execute(&ctx.db)
    .await
    .unwrap();

    let resolved = resolve_share_link(&ctx.db, &token.token)
        .await
        .unwrap()
        .ok()
        .unwrap();
    assert_eq!(resolved.link.id, grant.id);
    assert!(
        resolve_share_link(&ctx.db, &token.hash).await.unwrap().is_err(),
        "a digest is not a token"
    );

    let secret = &ctx.config.better_auth_secret;
    let later = chrono::Utc::now().timestamp() + 60;
    let value = grant_cookie_value(&grant.id, &grant.token, None, later, secret);
    let cookie = format!("{}={value}", grant.name);
    let access = share_access(&ctx.db, secret, &token.token, &cookie)
        .await
        .unwrap()
        .ok()
        .unwrap();
    assert!(access.granted, "a grant opens the link");
    let anonymous = share_access(&ctx.db, secret, &token.token, "")
        .await
        .unwrap()
        .ok()
        .unwrap();
    assert!(!anonymous.granted);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn rust_links_resolve_and_regenerating_kills_the_old_url_and_grant(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Viewer).await;
    let file_id = file(&ctx.db, &owner.id, "/", "a.txt", "k-a", Some("CLEAN")).await;
    let controls = ControlsInput {
        password: Some("hunter22".into()),
        label: Some("  Q4  ".into()),
        ..ControlsInput::default()
    };
    let item = create_share_link(&ctx, &owner, "203.0.113.9", ORIGIN, file_link(&file_id, controls))
        .await
        .unwrap();
    assert!(item.url.starts_with("http://localhost:3070/s/"));
    assert_eq!(item.label.as_deref(), Some("Q4"));
    assert!(item.has_password);
    let old = url_token(&item.url);

    let opened = open_share_link(
        &ctx,
        visitor(""),
        ORIGIN,
        OpenInput {
            token: old.clone(),
            password: Some("hunter22".into()),
            code: None,
        },
    )
    .await
    .unwrap();
    assert!(opened.result.ok, "{:?}", opened.result);
    let grant = opened.grant.unwrap();
    assert!(!grant.secure);
    let cookie = format!("{}={}", grant.name, grant.value);
    let secret = &ctx.config.better_auth_secret;
    assert!(
        share_access(&ctx.db, secret, &old, &cookie)
            .await
            .unwrap()
            .ok()
            .unwrap()
            .granted
    );

    let fresh = regenerate_share_link(&ctx, &owner, "203.0.113.9", ORIGIN, &item.id)
        .await
        .unwrap();
    let new = url_token(&fresh.url);
    assert_ne!(new, old);
    assert_eq!(
        resolve_share_link(&ctx.db, &old).await.unwrap().err(),
        Some(ShareLinkFailure::NotFound)
    );
    let after = share_access(&ctx.db, secret, &new, &cookie)
        .await
        .unwrap()
        .ok()
        .unwrap();
    assert!(!after.granted, "the old grant is bound to the old token");
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn password_and_otp_gates_follow_typescript(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Viewer).await;
    let file_id = file(&ctx.db, &owner.id, "/", "a.txt", "k-a", Some("CLEAN")).await;
    let item = create_share_link(
        &ctx,
        &owner,
        "1.1.1.1",
        ORIGIN,
        file_link(
            &file_id,
            ControlsInput {
                password: Some("hunter22".into()),
                ..ControlsInput::default()
            },
        ),
    )
    .await
    .unwrap();
    let token = url_token(&item.url);
    let open = |password: &str| OpenInput {
        token: token.clone(),
        password: Some(password.to_owned()),
        code: None,
    };
    let wrong = open_share_link(&ctx, visitor(""), ORIGIN, open("nope"))
        .await
        .unwrap();
    assert_eq!(wrong.result.message.as_deref(), Some("Incorrect password."));
    assert!(wrong.grant.is_none());

    // OTP: 5 wrong tries per issued code, then locked.
    let link_id = format!("otp-{}", uuid::Uuid::new_v4().simple());
    let code = issue_share_otp(&ctx, &link_id).await.unwrap();
    let wrong_code = if code == "000000" { "111111" } else { "000000" };
    for _ in 0..5 {
        assert_eq!(
            verify_share_otp(&ctx, &link_id, wrong_code).await.unwrap(),
            OtpCheck::Invalid
        );
    }
    assert_eq!(
        verify_share_otp(&ctx, &link_id, &code).await.unwrap(),
        OtpCheck::Locked
    );
    assert_eq!(
        verify_share_otp(&ctx, &link_id, &code).await.unwrap(),
        OtpCheck::Expired
    );
    let code = issue_share_otp(&ctx, &link_id).await.unwrap();
    assert_eq!(
        verify_share_otp(&ctx, &link_id, &code).await.unwrap(),
        OtpCheck::Ok
    );
    assert_eq!(
        verify_share_otp(&ctx, &link_id, &code).await.unwrap(),
        OtpCheck::Expired,
        "consumed"
    );
    let _: i64 = ::redis::AsyncCommands::del(&mut ctx.redis.conn(), &[format!("share:otp:{link_id}:tries")])
        .await
        .unwrap();
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_zip_streams_only_servable_files(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Admin).await;
    for (folder, name, key, scan) in [
        ("/team", "a.txt", "k1", Some("CLEAN")),
        ("/team/sub", "b.txt", "k2", None),
        ("/team/sub", "b.txt", "k3", Some("CLEAN")),
        ("/team", "evil.txt", "k4", Some("INFECTED")),
    ] {
        file(&ctx.db, &owner.id, folder, name, key, scan).await;
        ctx.storage
            .put_stream(key, &b"hello"[..], Some(5), "text/plain")
            .await
            .unwrap();
    }
    let item = create_share_link(
        &ctx,
        &owner,
        "1.1.1.1",
        ORIGIN,
        CreateLinkInput {
            target: CreateTarget::Folder("/team".into()),
            controls: ControlsInput::default(),
        },
    )
    .await
    .unwrap();
    assert_eq!(item.kind, ShareLinkKind::Folder);
    let token = url_token(&item.url);

    let view = public_share_view(&ctx, visitor(""), &token, PageQuery::default())
        .await
        .unwrap();
    let listing = view.content.unwrap().listing.unwrap();
    assert_eq!(listing.folders[0].dir, "sub");
    assert_eq!(
        listing.files.len(),
        2,
        "a.txt and evil.txt are listed, the gate applies to bytes"
    );

    let zip = shared_folder_zip(&ctx, visitor(""), &token, None)
        .await
        .unwrap()
        .ok()
        .unwrap();
    assert_eq!(zip.name, "team");
    let mut bytes = Vec::new();
    let mut body = zip.body;
    while let Some(chunk) = body.next().await {
        bytes.extend_from_slice(&chunk.unwrap());
    }
    #[allow(
        deprecated,
        reason = "the in-memory reader is the simplest check of a finished archive"
    )]
    let reader = async_zip::base::read::mem::ZipFileReader::new(bytes)
        .await
        .unwrap();
    let mut names: Vec<String> = reader
        .file()
        .entries()
        .iter()
        .map(|e| e.filename().as_str().unwrap().to_owned())
        .collect();
    names.sort();
    assert_eq!(names, ["a.txt", "sub/b (2).txt", "sub/b.txt"]);

    let escaped = shared_folder_zip(&ctx, visitor(""), &token, Some("../x"))
        .await
        .unwrap()
        .err();
    assert_eq!(escaped, Some(Refusal::NotFound));
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn view_only_and_used_up_links(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Viewer).await;
    let file_id = file(&ctx.db, &owner.id, "/", "a.txt", "k-a", Some("CLEAN")).await;
    ctx.storage
        .put_stream("k-a", &b"hello"[..], Some(5), "text/plain")
        .await
        .unwrap();
    let item = create_share_link(
        &ctx,
        &owner,
        "1.1.1.1",
        ORIGIN,
        file_link(
            &file_id,
            ControlsInput {
                max_downloads: Some(Some(1)),
                ..ControlsInput::default()
            },
        ),
    )
    .await
    .unwrap();
    let token = url_token(&item.url);
    let part = Some("bytes=1-3");
    let preview = shared_file_bytes(&ctx, visitor(""), &token, None, true, part)
        .await
        .unwrap()
        .expect("a preview is not a download");
    assert_eq!(preview.range, Some((1, 3)));
    assert_eq!(preview.body.collect().await.unwrap().to_vec(), b"ell");
    let first = shared_file_bytes(&ctx, visitor(""), &token, None, false, part)
        .await
        .unwrap();
    assert_eq!(
        first.expect("one download is left").range,
        None,
        "always the whole file"
    );
    let second = shared_file_bytes(&ctx, visitor(""), &token, None, false, None)
        .await
        .unwrap();
    assert_eq!(second.err(), Some(Refusal::Gone), "the download cap is used up");
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn request_links_store_drops_as_the_creators_files(db: PgPool) {
    let ctx = ctx(db).await;
    let owner = user(&ctx.db, Role::Admin).await;
    sqlx::query(r#"INSERT INTO folder (id, path, name, "ownerId") VALUES ($1, '/inbox', 'inbox', $2)"#)
        .bind(anticloud_core::ids::new_cuid())
        .bind(&owner.id)
        .execute(&ctx.db)
        .await
        .unwrap();
    let item = create_share_link(
        &ctx,
        &owner,
        "1.1.1.1",
        ORIGIN,
        CreateLinkInput {
            target: CreateTarget::Request("/inbox".into()),
            controls: ControlsInput {
                max_uploads: Some(Some(1)),
                allowed_extensions: Some(vec!["txt".into()]),
                ..ControlsInput::default()
            },
        },
    )
    .await
    .unwrap();
    let token = url_token(&item.url);
    let headers = |name: &'static str, length: &'static str| RequestUploadHeaders {
        content_length: Some(length),
        display_name: Some(name),
        content_type: Some("text/plain"),
        uploader_name: Some(" Jane\u{7} "),
    };

    let wrong_type = request_upload(&ctx, visitor(""), &token, headers("a.pdf", "5"), &b"hello"[..]).await;
    assert_eq!(wrong_type.unwrap_err().message(), "Allowed file types: txt");
    let short = request_upload(&ctx, visitor(""), &token, headers("a.txt", "9"), &b"hello"[..]).await;
    assert_eq!(
        short.unwrap_err().message(),
        "Upload was incomplete. Please try again."
    );

    let stored = request_upload(&ctx, visitor(""), &token, headers("a.txt", "5"), &b"hello"[..])
        .await
        .unwrap();
    assert!(stored.ok);
    assert_eq!(stored.name, "a.txt");
    let row: (Option<String>, String, i64) =
        sqlx::query_as(r#"SELECT "ownerId", "folderPath", size FROM file WHERE "displayName" = 'a.txt'"#)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
    assert_eq!(row, (Some(owner.id.clone()), "/inbox".to_owned(), 5));
    let (count, detail): (i32, Option<String>) = sqlx::query_as(
        r#"SELECT l."uploadCount", a.detail FROM share_link l
        JOIN share_link_access a ON a."linkId" = l.id AND a.event = 'UPLOAD' WHERE l.id = $1"#,
    )
    .bind(&item.id)
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(count, 1, "the failed upload gave its slot back");
    assert_eq!(detail.as_deref(), Some("a.txt (from Jane)"));

    let used_up = request_upload(&ctx, visitor(""), &token, headers("b.txt", "5"), &b"hello"[..]).await;
    assert_eq!(
        used_up.unwrap_err().message(),
        "This upload link is no longer accepting files"
    );
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_folder_link_marks_files_the_scanner_blocks(db: PgPool) {
    let owner = user(&db, Role::Viewer).await;
    file(&db, &owner.id, "/docs", "clean.txt", "k-clean", Some("CLEAN")).await;
    file(&db, &owner.id, "/docs", "worm.txt", "k-worm", Some("INFECTED")).await;
    let policy = ScanPolicy {
        enabled: true,
        strict: false,
    };
    let listing = list_folder_link_dir(&db, policy, "/docs", "/docs").await.unwrap();
    let seen: Vec<_> = listing
        .files
        .iter()
        .map(|f| (f.display_name.as_str(), f.blocked, f.preview_kind.is_some()))
        .collect();
    assert_eq!(seen, [("clean.txt", false, true), ("worm.txt", true, false)]);
}
