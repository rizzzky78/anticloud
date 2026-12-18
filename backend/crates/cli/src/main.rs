//! `anticloud-cli`: operational commands (`RUST_MIGRATION.md` §5). Subcommands are added
//! by the phases that need them (`db`, `backfill`, `openapi`, `cache`).

mod db;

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
    /// Print the CLI version.
    Version,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Db { command } => db::run(command).await?,
        Command::Version => println!("anticloud-cli {}", env!("CARGO_PKG_VERSION")),
    }
    Ok(())
}
