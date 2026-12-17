//! `anticloud-cli`: operational commands (`RUST_MIGRATION.md` §5). Subcommands are added
//! by the phases that need them (`db`, `backfill`, `openapi`, `cache`).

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
    /// Print the CLI version.
    Version,
}

fn main() {
    match Cli::parse().command {
        Command::Version => println!("anticloud-cli {}", env!("CARGO_PKG_VERSION")),
    }
}
