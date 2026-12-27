//! PostgreSQL pool construction and helpers (R0.4; port of `lib/db.ts`).
//!
//! The pool connects lazily, like the Prisma client it replaces: a process that boots while
//! Postgres is briefly down stays up, and `/readyz` reports the outage instead of the
//! container crash-looping. TLS follows the `sslmode` in `DATABASE_URL` (rustls).

use std::str::FromStr;
use std::time::Duration;

use secrecy::{ExposeSecret, SecretString};
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

use crate::error::{AppError, AppResult};

/// Longest wait for a free pool connection before a query fails.
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);
/// Server-side statement timeout set on every connection (milliseconds); a query that needs
/// longer raises it with `SET LOCAL statement_timeout` inside its transaction.
const STATEMENT_TIMEOUT_MS: &str = "30000";

/// Build the pool. No connection is opened until the first query.
///
/// JIT is off: the access predicates have many subplans and a high cost estimate, so Postgres
/// spent 1.6 s compiling a listing query that runs in 1 ms. The time zone is fixed because every
/// timestamp column holds UTC wall-clock time and is compared with `NOW()`.
pub fn connect(database_url: &SecretString, max_connections: u32) -> AppResult<PgPool> {
    let options = PgConnectOptions::from_str(database_url.expose_secret())
        .map_err(AppError::internal)?
        .options([
            ("statement_timeout", STATEMENT_TIMEOUT_MS),
            ("jit", "off"),
            ("timezone", "UTC"),
        ]);
    Ok(PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(ACQUIRE_TIMEOUT)
        .connect_lazy_with(options))
}

/// Readiness probe: one `SELECT 1` round trip.
pub async fn ping(pool: &PgPool) -> AppResult<()> {
    sqlx::query("SELECT 1").execute(pool).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn connections_run_with_a_statement_timeout_and_without_jit() {
        let url = SecretString::from(std::env::var("DATABASE_URL").expect("DATABASE_URL"));
        let pool = connect(&url, 1).expect("pool");
        let show = async |sql: &'static str| -> String {
            sqlx::query_scalar(sql).fetch_one(&pool).await.expect("setting")
        };
        assert_eq!(show("SHOW jit").await, "off");
        assert_eq!(show("SHOW statement_timeout").await, "30s");
    }
}
