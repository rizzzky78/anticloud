//! R12.3 reads added for the Next.js pages: the guest file viewer of `/public/[id]`, the user
//! badge of `/search`, the `?page=` paging of `/public` and the folder-link listing of `/s/…`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{body_json, ctx, request, send, sign_in, test_id};
use serde_json::{Value, json};
use sqlx::PgPool;

/// A clean PDF of `owner`, created `minutes_ago` minutes ago.
async fn insert_file(
    db: &PgPool,
    owner: &str,
    visibility: &str,
    password: Option<&str>,
    minutes_ago: i32,
) -> String {
    let id = format!("f{}", test_id());
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size, "ownerId", visibility,
            "accessPasswordHash", "scanStatus", "createdAt")
        VALUES ($1, 'Report.pdf', $1, 'application/pdf', 42, $2, $3::"Visibility", $4, 'CLEAN',
            now() - make_interval(mins => $5))"#,
    )
    .bind(&id)
    .bind(owner)
    .bind(visibility)
    .bind(password)
    .bind(minutes_ago)
    .execute(db)
    .await
    .unwrap();
    id
}

fn get(uri: &str, cookie: Option<&str>) -> Request<Body> {
    request("GET", uri, cookie).body(Body::empty()).unwrap()
}

#[sqlx::test(migrations = "../../migrations")]
async fn guests_view_public_files_and_locked_files_hide_their_owner(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let public = insert_file(&ctx.db, &owner, "PUBLIC", None, 0).await;
    let private = insert_file(&ctx.db, &owner, "PRIVATE", None, 0).await;
    let locked = insert_file(&ctx.db, &owner, "PUBLIC", Some("argon2-hash"), 0).await;
    let uri = |id: &str| format!("/api/v1/public/files/{id}");

    let response = send(&app, get(&uri(&public), None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let view = body_json(response).await;
    assert_eq!(view["id"], public.as_str());
    assert_eq!(view["displayName"], "Report.pdf");
    assert_eq!(view["mimeType"], "application/pdf");
    assert_eq!(view["size"], "42");
    assert_eq!(view["ownerName"], "Test User");
    assert_eq!(view["hasPassword"], false);
    assert_eq!(view["locked"], false);
    assert_eq!(view["blocked"], false);
    assert!(view["createdAt"].as_str().unwrap().ends_with('Z'));

    assert_eq!(
        send(&app, get(&uri(&private), None)).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(&app, get(&uri("missing"), None)).await.status(),
        StatusCode::NOT_FOUND
    );
    let own = send(&app, get(&uri(&private), Some(&owner_cookie))).await;
    assert_eq!(
        own.status(),
        StatusCode::OK,
        "the owner reads their private file here too"
    );

    let view = body_json(send(&app, get(&uri(&locked), None)).await).await;
    assert_eq!(view["locked"], true);
    assert_eq!(view["hasPassword"], true);
    assert_eq!(view["ownerName"], Value::Null);

    sqlx::query(r#"UPDATE file SET "deletedAt" = now() WHERE id = $1"#)
        .bind(&public)
        .execute(&ctx.db)
        .await
        .unwrap();
    assert_eq!(
        send(&app, get(&uri(&public), None)).await.status(),
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrations = "../../migrations")]
async fn user_badge_lookup_is_minimal_and_signed_in_only(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (id, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let uri = format!("/api/v1/users/{id}");

    let response = send(&app, get(&uri, Some(&cookie))).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await,
        json!({ "id": id, "name": "Test User", "username": null, "image": null })
    );
    let missing = send(&app, get("/api/v1/users/nobody", Some(&cookie))).await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        send(&app, get(&uri, None)).await.status(),
        StatusCode::UNAUTHORIZED
    );
}

fn listed_ids(page: &Value) -> Vec<String> {
    page["buckets"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|b| b["files"].as_array().unwrap())
        .map(|f| f["id"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrations = "../../migrations")]
async fn public_listing_pages_by_offset_and_ignores_the_session(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let mut newest_first = Vec::new();
    for minutes_ago in [1, 2, 3] {
        newest_first.push(insert_file(&ctx.db, &owner, "PUBLIC", None, minutes_ago).await);
    }
    insert_file(&ctx.db, &owner, "PRIVATE", None, 0).await;

    let first = body_json(send(&app, get("/api/files?view=public&pageSize=2", None)).await).await;
    let uri = "/api/files?view=public&pageSize=2&offset=2";
    let second = body_json(send(&app, get(uri, Some(&owner_cookie))).await).await;
    assert_eq!(listed_ids(&first), newest_first[..2]);
    assert_eq!(
        listed_ids(&second),
        newest_first[2..],
        "the owner's private file stays out"
    );
    let own = body_json(send(&app, get("/api/files?pageSize=2&offset=2", Some(&owner_cookie))).await).await;
    assert_eq!(
        listed_ids(&own).len(),
        2,
        "the folder view of the owner includes it"
    );

    let negative = send(&app, get("/api/files?offset=-1", None)).await;
    assert_eq!(negative.status(), StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_link_listing_keeps_the_download_setting_and_preview_kinds(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let folder = format!("d{}", test_id());
    sqlx::query(
        r#"INSERT INTO folder (id, path, name, "ownerId", "updatedAt") VALUES ($1, '/proj', 'proj', $2, now())"#,
    )
    .bind(&folder)
    .bind(&owner)
    .execute(&ctx.db)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size, "ownerId", "folderPath", "scanStatus")
        VALUES ($1, 'cover.png', $1, 'image/png', 9, $2, '/proj', 'CLEAN')"#,
    )
    .bind(format!("f{}", test_id()))
    .bind(&owner)
    .execute(&ctx.db)
    .await
    .unwrap();
    let token = format!("legacy{}", test_id());
    sqlx::query(
        r#"INSERT INTO share_link (id, kind, "folderId", token, "createdById", "maxDownloads", "downloadCount")
        VALUES ($1, 'FOLDER', $2, $3, $4, 1, 1)"#,
    )
    .bind(format!("l{}", test_id()))
    .bind(&folder)
    .bind(&token)
    .bind(&owner)
    .execute(&ctx.db)
    .await
    .unwrap();

    let landing = body_json(send(&app, get(&format!("/api/v1/public/share/{token}"), None)).await).await;
    let content = &landing["content"];
    assert_eq!(content["kind"], "FOLDER");
    assert_eq!(content["folderName"], "proj");
    assert_eq!(
        content["allowDownload"], true,
        "the setting, not the remaining count"
    );
    assert_eq!(content["downloadsLeft"], 0);
    assert_eq!(content["listing"]["files"][0]["displayName"], "cover.png");
    assert_eq!(content["listing"]["files"][0]["previewKind"], "image");
}
