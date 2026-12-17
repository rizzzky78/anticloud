//! `anticloud-cli db`: schema migrations owned by sqlx (R1.2, decision D2).
//!
//! `migrate` applies `backend/migrations` (embedded at compile time). `baseline` adopts a
//! database that Prisma created (`prisma db push` + `scripts/setup-fts.ts`, i.e. production): it
//! records `0001_baseline` as applied without running it, so the next `migrate` starts at 0002.

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use secrecy::{ExposeSecret, SecretString};
use sqlx::migrate::{Migrate, Migrator};
use sqlx::{Connection, PgConnection};

/// Every migration in `backend/migrations`, embedded at compile time (`build.rs` reruns the
/// embedding when the directory changes).
static MIGRATOR: Migrator = sqlx::migrate!("../../migrations");

/// Version of `0001_baseline.sql`, the schema Prisma left behind.
const BASELINE_VERSION: i64 = 1;

/// `db` subcommands.
#[derive(Debug, Subcommand)]
pub enum DbCommand {
    /// Apply every pending migration (creates the full schema on an empty database).
    Migrate(ConnArgs),
    /// Record `0001_baseline` as applied on a database Prisma created, without running it.
    Baseline(ConnArgs),
}

/// Connection options shared by every `db` subcommand.
#[derive(Debug, Args)]
pub struct ConnArgs {
    /// PostgreSQL connection URL.
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    database_url: SecretString,
}

/// What `db baseline` did.
#[derive(Debug, PartialEq, Eq)]
enum Baseline {
    /// Version 1 was recorded by this run.
    Recorded,
    /// Version 1 was already recorded; nothing changed.
    AlreadyRecorded,
}

/// Run one `db` subcommand.
pub async fn run(command: DbCommand) -> Result<()> {
    match command {
        DbCommand::Migrate(args) => {
            let mut conn = args.connect().await?;
            let applied = migrate(&mut conn).await?;
            conn.close().await?;
            if applied.is_empty() {
                println!("database is up to date");
            }
            for version in applied {
                println!("applied migration {version:04}");
            }
        }
        DbCommand::Baseline(args) => {
            let mut conn = args.connect().await?;
            let outcome = baseline(&mut conn).await?;
            conn.close().await?;
            match outcome {
                Baseline::Recorded => println!("recorded migration 0001 as applied; run `db migrate` next"),
                Baseline::AlreadyRecorded => println!("migration 0001 is already recorded; nothing to do"),
            }
        }
    }
    Ok(())
}

impl ConnArgs {
    /// Open one connection; migrations need nothing more than that.
    async fn connect(&self) -> Result<PgConnection> {
        PgConnection::connect(self.database_url.expose_secret())
            .await
            .context("connecting to PostgreSQL")
    }
}

/// Apply every pending migration and return the versions this run applied.
async fn migrate(conn: &mut PgConnection) -> Result<Vec<i64>> {
    let before = applied_versions(conn).await?;
    MIGRATOR.run(&mut *conn).await.context("applying migrations")?;
    let after = applied_versions(conn).await?;
    Ok(after
        .into_iter()
        .filter(|version| !before.contains(version))
        .collect())
}

/// Mark `0001_baseline` as applied on a database that already holds the Prisma schema.
///
/// Refuses on a database without the application schema (that one needs `db migrate`). Uses
/// sqlx's own migration table DDL and its `skip`, which records the embedded checksum without
/// executing the SQL and fails if a different 0001 was recorded before. Runs in one transaction
/// and changes no application table.
async fn baseline(conn: &mut PgConnection) -> Result<Baseline> {
    let mut tx = conn.begin().await?;
    let has_schema = sqlx::query_scalar!(r#"SELECT to_regclass('"user"') IS NOT NULL AS "exists!""#)
        .fetch_one(&mut *tx)
        .await?;
    if !has_schema {
        bail!("table \"user\" does not exist, so this is not a Prisma-created database: run `db migrate`");
    }
    let already = applied_versions(&mut tx).await?.contains(&BASELINE_VERSION);
    MIGRATOR
        .skip(&mut *tx, Some(BASELINE_VERSION))
        .await
        .context("recording the baseline")?;
    tx.commit().await?;
    Ok(if already {
        Baseline::AlreadyRecorded
    } else {
        Baseline::Recorded
    })
}

/// Versions recorded in sqlx's migration table (created if missing, as `migrate` would).
async fn applied_versions(conn: &mut PgConnection) -> Result<Vec<i64>> {
    conn.ensure_migrations_table(&MIGRATOR.table_name).await?;
    Ok(conn
        .list_applied_migrations(&MIGRATOR.table_name)
        .await?
        .into_iter()
        .map(|migration| migration.version)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::{Executor, PgPool};

    fn versions_after(version: i64) -> Vec<i64> {
        MIGRATOR
            .iter()
            .map(|m| m.version)
            .filter(|v| *v > version)
            .collect()
    }

    #[sqlx::test(migrations = false)]
    async fn migrate_builds_an_empty_database_and_baseline_refuses_it(pool: PgPool) {
        let mut conn = pool.acquire().await.unwrap();

        assert!(baseline(&mut conn).await.is_err());
        assert_eq!(migrate(&mut conn).await.unwrap(), versions_after(0));
        assert_eq!(migrate(&mut conn).await.unwrap(), Vec::<i64>::new());
        assert_eq!(baseline(&mut conn).await.unwrap(), Baseline::AlreadyRecorded);
    }

    #[sqlx::test(migrations = false)]
    async fn baseline_adopts_a_prisma_database_without_rerunning_0001(pool: PgPool) {
        let mut conn = pool.acquire().await.unwrap();
        let baseline_sql = MIGRATOR.iter().find(|m| m.version == BASELINE_VERSION).unwrap();
        conn.execute(baseline_sql.sql.clone()).await.unwrap();

        assert_eq!(baseline(&mut conn).await.unwrap(), Baseline::Recorded);
        assert_eq!(baseline(&mut conn).await.unwrap(), Baseline::AlreadyRecorded);
        assert_eq!(
            migrate(&mut conn).await.unwrap(),
            versions_after(BASELINE_VERSION)
        );
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn every_updated_at_column_has_a_default_and_a_trigger(pool: PgPool) {
        let columns = sqlx::query_scalar!(
            r#"SELECT count(*) AS "n!" FROM information_schema.columns
            WHERE table_schema = current_schema() AND column_name = 'updatedAt'"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let without_default = sqlx::query_scalar!(
            r#"SELECT count(*) AS "n!" FROM information_schema.columns
            WHERE table_schema = current_schema() AND column_name = 'updatedAt'
                AND column_default IS NULL"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let triggers = sqlx::query_scalar!(
            r#"SELECT count(*) AS "n!" FROM pg_trigger WHERE tgname LIKE '%\_set\_updated\_at'"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();

        assert_eq!(columns, 12);
        assert_eq!(without_default, 0);
        assert_eq!(triggers, columns);
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn updated_at_is_set_on_insert_bumped_when_omitted_and_kept_when_explicit(pool: PgPool) {
        sqlx::query!(r#"INSERT INTO job (id, type, payload) VALUES ('j1', 'THUMBNAIL', '{}')"#)
            .execute(&pool)
            .await
            .unwrap();

        sqlx::query!(r#"UPDATE job SET "updatedAt" = '2000-01-01' WHERE id = 'j1'"#)
            .execute(&pool)
            .await
            .unwrap();
        let kept = sqlx::query_scalar!(
            r#"SELECT "updatedAt" = '2000-01-01'::timestamp AS "kept!" FROM job WHERE id = 'j1'"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(kept, "an explicit updatedAt must survive the trigger");

        sqlx::query!(r#"UPDATE job SET attempts = attempts + 1 WHERE id = 'j1'"#)
            .execute(&pool)
            .await
            .unwrap();
        let bumped = sqlx::query_scalar!(
            r#"SELECT "updatedAt" > '2000-01-01'::timestamp AS "bumped!" FROM job WHERE id = 'j1'"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(bumped, "an UPDATE that omits updatedAt must bump it");
    }
}
