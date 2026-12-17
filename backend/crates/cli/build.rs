//! Recompile when a migration is added or changed: `sqlx::migrate!` in `src/db.rs` embeds
//! `backend/migrations` at compile time and would otherwise keep a stale copy.

fn main() {
    println!("cargo:rerun-if-changed=../../migrations");
}
