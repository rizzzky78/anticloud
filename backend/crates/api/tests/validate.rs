//! `ValidJson` / `ValidQuery` (§7.4): parse failures and validation failures are
//! `400 BAD_REQUEST` with a client-safe message.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "test code")]

use anticloud_api::extract::{ValidJson, ValidQuery};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::routing::{get, post};
use http_body_util::BodyExt;
use serde::Deserialize;
use tower::ServiceExt;
use validator::Validate;

#[derive(Deserialize, Validate)]
struct Rename {
    #[validate(length(min = 1, max = 5, message = "Name must be 1-5 characters"))]
    name: String,
}

fn app() -> Router {
    Router::new()
        .route(
            "/json",
            post(|ValidJson(body): ValidJson<Rename>| async move { body.name }),
        )
        .route(
            "/query",
            get(|ValidQuery(query): ValidQuery<Rename>| async move { query.name }),
        )
}

async fn send(request: Request<Body>) -> (StatusCode, String) {
    let response = app().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn json(body: &str) -> Request<Body> {
    Request::post("/json")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_owned()))
        .unwrap()
}

#[tokio::test]
async fn json_bodies_are_parsed_and_validated() {
    assert_eq!(
        send(json(r#"{"name":"abc"}"#)).await,
        (StatusCode::OK, "abc".to_owned())
    );

    let (status, body) = send(json(r#"{"name":"too long"}"#)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.contains("Name must be 1-5 characters"), "{body}");

    let (status, body) = send(json("{not json")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.contains("Invalid request body"), "{body}");
}

#[tokio::test]
async fn query_strings_are_parsed_and_validated() {
    let get = |uri: &str| Request::get(uri).body(Body::empty()).unwrap();
    assert_eq!(
        send(get("/query?name=ab")).await,
        (StatusCode::OK, "ab".to_owned())
    );
    assert_eq!(send(get("/query?name=")).await.0, StatusCode::BAD_REQUEST);
    let (status, body) = send(get("/query")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.contains("Invalid query parameters"), "{body}");
}
