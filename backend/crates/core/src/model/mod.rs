//! Typed rows and enums for every table (R1.3).
//!
//! Tables keep Prisma's names (`snake_case`, `@@map`) and **camelCase columns**, so SQL always
//! quotes columns (`"createdAt"`). Row structs use `snake_case` fields: `FromRow` maps them with
//! `rename_all = "camelCase"`, and `query_as!` queries alias each column (`"createdAt" AS
//! created_at`) and override Postgres enums (`role AS "role: Role"`). Every row type has a
//! `find` lookup that selects all its columns, which is the compile-time schema guard: a column
//! renamed, retyped or dropped in a migration fails `cargo sqlx prepare`.

mod access;
mod auth;
mod enums;
mod files;
mod ops;
mod sharing;

pub use access::*;
pub use auth::*;
pub use enums::*;
pub use files::*;
pub use ops::*;
pub use sharing::*;

/// Timestamp column type.
///
/// Every timestamp column is Prisma's `timestamp(3) without time zone` holding **UTC** wall-clock
/// time. sqlx maps that type to `NaiveDateTime` (`DateTime<Utc>` only matches `timestamptz`, so
/// it would need a per-column override in every query and would bind as `timestamptz`). Convert
/// at the DTO edge with `.and_utc()`. Columns must not be retyped before R14 (§12.2).
pub type Timestamp = chrono::NaiveDateTime;
