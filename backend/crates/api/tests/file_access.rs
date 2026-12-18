//! R3.5 `FileAccess<M>` extractor: status mapping for guests on a fresh `#[sqlx::test]`
//! database (`404` unknown file, `403` below the minimum, the resolved level otherwise).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use anticloud_api::AppState;
use anticloud_api::extract::{FileAccess, Guest, Viewer};
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use sqlx::PgPool;
use tower::ServiceExt;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

/// A `Ctx` on the dev Redis whose pool is the test database.
fn ctx(db: PgPool) -> Ctx {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", "localhost".to_owned()),
        ("MINIO_PORT", "9000".to_owned()),
        ("MINIO_ACCESS_KEY", "unused".to_owned()),
        ("MINIO_SECRET_KEY", "unused".to_owned()),
        ("MINIO_BUCKET", "unused".to_owned()),
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
        ("BETTER_AUTH_URL", "http://localhost:3070".to_owned()),
        ("APP_URL", "http://localhost:3070".to_owned()),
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
    Ctx { db, ..ctx }
}

fn app(ctx: Ctx) -> Router {
    Router::new()
        .route(
            "/guest/{id}",
            get(|access: FileAccess<Guest>| async move { format!("{:?}", access.level) }),
        )
        .route(
            "/viewer/{id}",
            get(|access: FileAccess<Viewer>| async move { format!("{:?}", access.level) }),
        )
        .with_state(AppState(ctx))
}

async fn file(db: &PgPool, visibility: &str) -> String {
    let id = anticloud_core::ids::new_cuid();
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "folderPath", "objectKey", "mimeType", size, visibility)
        VALUES ($1, 'f.txt', '/', $1, 'text/plain', 1, $2::"Visibility")"#,
    )
    .bind(&id)
    .bind(visibility)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn status(app: &Router, uri: &str) -> StatusCode {
    let request = Request::get(uri).body(Body::empty()).unwrap();
    app.clone().oneshot(request).await.unwrap().status()
}

#[sqlx::test(migrations = "../../migrations")]
async fn guests_resolve_against_the_route_file(db: PgPool) {
    let public = file(&db, "PUBLIC").await;
    let private = file(&db, "PRIVATE").await;
    let app = app(ctx(db));

    assert_eq!(status(&app, &format!("/guest/{public}")).await, StatusCode::OK);
    assert_eq!(
        status(&app, &format!("/viewer/{public}")).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&app, &format!("/guest/{private}")).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(status(&app, "/guest/does-not-exist").await, StatusCode::NOT_FOUND);
}
