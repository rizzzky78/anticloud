//! `anticloud-cli`: operational commands (`RUST_MIGRATION.md` §5). Subcommands are added
//! by the phases that need them (`db`, `backfill`, `openapi`, `cache`).
//!
//! Boot plumbing: commands that touch infrastructure call [`load_config`] (and then
//! `Ctx::connect`), so `version` and `--help` work without any environment. Errors print
//! their whole cause chain to stderr and exit non-zero.

mod backfill;
mod cache;
mod db;

use std::process::ExitCode;

use anticloud_core::config::Config;
use anticloud_core::ctx::Ctx;
use anticloud_core::redis::RedisHandle;
use clap::{Parser, Subcommand};

/// Anticloud operations CLI.
#[derive(Debug, Parser)]
#[command(name = "anticloud-cli", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

/// Available subcommands.
#[derive(Debug, Subcommand)]
enum Command {
    /// Database schema migrations.
    Db {
        #[command(subcommand)]
        command: db::DbCommand,
    },
    /// One-off passes over existing rows (thumbnails, checksums).
    Backfill {
        #[command(subcommand)]
        command: backfill::BackfillCommand,
    },
    /// Derived Redis caches (cutover and rollback flush).
    Cache {
        #[command(subcommand)]
        command: cache::CacheCommand,
    },
    /// Print the OpenAPI document of the HTTP API as JSON (committed as `backend/openapi.json`).
    Openapi,
    /// Print the CLI version.
    Version,
    /// Validate the environment like the api and worker do at boot, without connecting.
    CheckConfig,
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Cli::parse().command).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err:#}");
            ExitCode::FAILURE
        }
    }
}

/// Dispatch one subcommand.
async fn run(command: Command) -> anyhow::Result<()> {
    match command {
        Command::Db { command } => db::run(command).await?,
        Command::Backfill { command } => {
            let ctx = Ctx::connect(load_config()?, BACKFILL_MAX_CONNECTIONS)?;
            backfill::run(command, &ctx).await?;
        }
        Command::Cache { command } => {
            let redis = RedisHandle::connect(&load_config()?.redis_url)?;
            cache::run(command, &redis).await?;
        }
        Command::Openapi => println!("{}", anticloud_api::openapi::doc().to_pretty_json()?),
        Command::Version => println!("anticloud-cli {}", env!("CARGO_PKG_VERSION")),
        Command::CheckConfig => {
            load_config()?;
            println!("configuration is valid");
        }
    }
    Ok(())
}

/// Postgres connections of a backfill run (it works sequentially).
const BACKFILL_MAX_CONNECTIONS: u32 = 2;

/// Load and validate the environment (the same contract as the api and worker).
fn load_config() -> anyhow::Result<Config> {
    Ok(Config::from_env()?)
}
