//! `OpenAPI` document of the HTTP API (R12.1), the contract the generated TS client
//! (`lib/api/schema.d.ts`) is built from.
//!
//! Every route module declares a `pub(crate) struct ApiDoc` listing all of its handlers; [`doc`]
//! merges them under one root that carries the security schemes and the shared error body.
//! Operations need the session cookie unless their `#[utoipa::path]` says otherwise
//! (`security(())` for public routes). `anticloud-cli openapi` prints the result, committed as
//! `backend/openapi.json`; `tests/openapi.rs` fails when a route is undocumented or the
//! committed file is stale.

use anticloud_core::crypto::SESSION_COOKIE;
use anticloud_core::error::ApiErrorBody;
use utoipa::openapi::security::{ApiKey, ApiKeyValue, HttpAuthScheme, HttpBuilder, SecurityScheme};
use utoipa::{Modify, OpenApi};

use crate::routes;

/// Root of the document: metadata, security and shared schemas, no paths of its own.
#[derive(OpenApi)]
#[openapi(
    info(
        title = "Anticloud API",
        description = "Rust backend of Anticloud. Errors are `ApiErrorBody` with the codes of `lib/result.ts`."
    ),
    modifiers(&SecuritySchemes),
    components(schemas(ApiErrorBody)),
    security(("session_cookie" = []))
)]
struct RootDoc;

/// Registers the schemes the operations refer to by name.
struct SecuritySchemes;

impl Modify for SecuritySchemes {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "session_cookie",
            SecurityScheme::ApiKey(ApiKey::Cookie(ApiKeyValue::with_description(
                SESSION_COOKIE,
                "Better-Auth session cookie (`__Secure-` prefixed on HTTPS origins).",
            ))),
        );
        components.add_security_scheme(
            "cron_secret",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .description(Some(
                        "`Authorization: Bearer <CRON_SECRET>` of machine endpoints (metrics, cron).",
                    ))
                    .build(),
            ),
        );
    }
}

/// The merged document.
pub fn doc() -> utoipa::openapi::OpenApi {
    module_docs()
        .into_iter()
        .fold(RootDoc::openapi(), utoipa::openapi::OpenApi::merge_from)
}

/// One line per route module, alphabetical (a shared registration point, `RUST_MIGRATION.md`
/// §9.4).
fn module_docs() -> Vec<utoipa::openapi::OpenApi> {
    vec![
        routes::admin_users::ApiDoc::openapi(),
        routes::audit::ApiDoc::openapi(),
        routes::cron::ApiDoc::openapi(),
        routes::downloads::ApiDoc::openapi(),
        routes::drive::ApiDoc::openapi(),
        routes::files::ApiDoc::openapi(),
        routes::folders::ApiDoc::openapi(),
        routes::groups::ApiDoc::openapi(),
        routes::health::ApiDoc::openapi(),
        routes::mentions::ApiDoc::openapi(),
        routes::notes::ApiDoc::openapi(),
        routes::notifications::ApiDoc::openapi(),
        routes::ops::ApiDoc::openapi(),
        routes::public_share::ApiDoc::openapi(),
        routes::scan::ApiDoc::openapi(),
        routes::search::ApiDoc::openapi(),
        routes::share_links::ApiDoc::openapi(),
        routes::shares::ApiDoc::openapi(),
        routes::tags::ApiDoc::openapi(),
        routes::uploads::ApiDoc::openapi(),
        routes::users::ApiDoc::openapi(),
    ]
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    /// Drop doc text, which may differ between otherwise identical copies of a DTO.
    fn shape(value: &mut serde_json::Value) {
        match value {
            serde_json::Value::Object(map) => {
                map.remove("description");
                map.values_mut().for_each(shape);
            }
            serde_json::Value::Array(items) => items.iter_mut().for_each(shape),
            _ => {}
        }
    }

    /// Merging keeps one schema per name, so two modules with different DTOs of the same
    /// name would silently lose one. Rename one with `#[schema(as = NewName)]`.
    #[test]
    fn schema_names_are_unique_across_modules() {
        let mut seen: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        let mut clashes = Vec::new();
        for module in module_docs() {
            let Some(components) = module.components else {
                continue;
            };
            for (name, schema) in components.schemas {
                let mut schema = serde_json::to_value(schema).unwrap();
                shape(&mut schema);
                if seen.get(&name).is_some_and(|previous| *previous != schema) {
                    clashes.push(name.clone());
                }
                seen.insert(name, schema);
            }
        }
        assert!(clashes.is_empty(), "different schemas share a name: {clashes:?}");
    }
}
