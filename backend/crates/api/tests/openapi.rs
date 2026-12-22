//! The `OpenAPI` document is the contract of the generated TS client (R12.1): every routed
//! operation is documented, nothing documented is unrouted, every `$ref` resolves, and the
//! committed `backend/openapi.json` matches the code.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::BTreeSet;
use std::path::Path;

use anticloud_api::openapi::doc;
use serde_json::Value;

const METHODS: [&str; 5] = ["get", "post", "put", "patch", "delete"];

/// `(METHOD path)` pairs registered with `.route("…", get(…).post(…))` in `src/routes/*.rs`.
///
/// axum cannot list its routes at runtime, so the registrations are read from source. They are
/// all string literals by convention; a non-literal path would show up here as a mismatch.
fn routed_operations() -> BTreeSet<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/routes");
    let mut operations = BTreeSet::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let source = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        for (_, rest) in source
            .match_indices(".route(")
            .map(|(i, m)| source.split_at(i + m.len()))
        {
            let args = balanced(rest);
            let path = args.split('"').nth(1).unwrap();
            for method in METHODS {
                if calls(args, method) {
                    operations.insert(format!("{} {path}", method.to_uppercase()));
                }
            }
        }
    }
    operations
}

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
    panic!("unbalanced .route( call");
}

/// `args` calls the method router `name(…)` (not a handler that merely ends in `name`).
fn calls(args: &str, name: &str) -> bool {
    args.match_indices(&format!("{name}(")).any(|(i, _)| {
        !args[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric() || c == '_')
    })
}

fn documented_operations(doc: &Value) -> BTreeSet<String> {
    let mut operations = BTreeSet::new();
    for (path, item) in doc["paths"].as_object().unwrap() {
        for method in METHODS {
            if item.get(method).is_some() {
                operations.insert(format!("{} {path}", method.to_uppercase()));
            }
        }
    }
    operations
}

fn refs<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                match (key.as_str(), child) {
                    ("$ref", Value::String(target)) => out.push(target),
                    _ => refs(child, out),
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|child| refs(child, out)),
        _ => {}
    }
}

#[test]
fn every_route_is_documented_and_every_operation_routed() {
    let doc = serde_json::to_value(doc()).unwrap();
    let routed = routed_operations();
    let documented = documented_operations(&doc);
    let undocumented: Vec<_> = routed.difference(&documented).collect();
    let unrouted: Vec<_> = documented.difference(&routed).collect();
    assert!(
        undocumented.is_empty(),
        "routes without #[utoipa::path] in their module's ApiDoc: {undocumented:?}"
    );
    assert!(unrouted.is_empty(), "documented but not routed: {unrouted:?}");
    assert!(routed.len() > 90, "route scan found only {}", routed.len());
}

#[test]
fn every_schema_reference_resolves() {
    let doc = serde_json::to_value(doc()).unwrap();
    let mut targets = Vec::new();
    refs(&doc, &mut targets);
    let missing: BTreeSet<_> = targets
        .into_iter()
        .filter(|target| {
            let name = target.strip_prefix("#/components/schemas/").unwrap();
            doc["components"]["schemas"].get(name).is_none()
        })
        .collect();
    assert!(missing.is_empty(), "unresolved $ref: {missing:?}");
}

/// openapi-typescript keys `operations` by id, so a duplicate silently gives one of the two
/// operations the other's types. utoipa defaults the id to the handler's fn name.
#[test]
fn operation_ids_are_unique() {
    let doc = serde_json::to_value(doc()).unwrap();
    let mut seen = std::collections::BTreeMap::<String, String>::new();
    let mut duplicates = Vec::new();
    for (path, item) in doc["paths"].as_object().unwrap() {
        for (method, op) in item.as_object().unwrap() {
            let Some(id) = op.get("operationId").and_then(Value::as_str) else {
                continue;
            };
            let here = format!("{} {path}", method.to_uppercase());
            if let Some(first) = seen.insert(id.to_owned(), here.clone()) {
                duplicates.push(format!("{id}: {first} and {here}"));
            }
        }
    }
    assert!(
        duplicates.is_empty(),
        "set operation_id on one of each: {duplicates:?}"
    );
}

/// A query struct without `#[into_params(parameter_in = Query)]` is documented as path
/// parameters, which typed clients then put in the URL path.
#[test]
fn path_parameters_appear_in_their_path() {
    let doc = serde_json::to_value(doc()).unwrap();
    let mut misplaced = Vec::new();
    for (path, item) in doc["paths"].as_object().unwrap() {
        for (method, op) in item.as_object().unwrap() {
            for param in op["parameters"].as_array().into_iter().flatten() {
                let name = param["name"].as_str().unwrap_or_default();
                if param["in"] == "path" && !path.contains(&format!("{{{name}}}")) {
                    misplaced.push(format!("{} {path}: {name}", method.to_uppercase()));
                }
            }
        }
    }
    assert!(
        misplaced.is_empty(),
        "add #[into_params(parameter_in = Query)]: {misplaced:?}"
    );
}

#[test]
fn committed_document_is_current() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../openapi.json");
    let committed: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert!(
        committed == serde_json::to_value(doc()).unwrap(),
        "backend/openapi.json is stale: run `anticloud-cli openapi > openapi.json`, then \
         `bunx openapi-typescript backend/openapi.json -o lib/api/schema.d.ts`"
    );
}
