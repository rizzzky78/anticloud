//! Postgres enum types, named and spelled exactly as in `prisma/schema.prisma`.
//!
//! Serialised with the same `SCREAMING_SNAKE_CASE` strings the TypeScript client already
//! uses, so DTOs carrying them stay wire-compatible.

use serde::{Deserialize, Serialize};

/// Declares a Postgres enum with sqlx, serde and OpenAPI support.
///
/// The Postgres type names are mixed-case quoted identifiers (`"JobType"`), so the sqlx type name
/// must carry the quotes: sqlx resolves bound parameters with `to_regtype(name)`, which folds an
/// unquoted `JobType` to `jobtype` and fails with "type not found". Name comparisons in sqlx
/// treat `"JobType"` and `JobType` as equal, so decoding is unaffected.
macro_rules! pg_enum {
    ($(#[$meta:meta])* $name:ident => $pg:literal { $($(#[$vmeta:meta])* $variant:ident),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type, utoipa::ToSchema)]
        #[sqlx(type_name = $pg, rename_all = "SCREAMING_SNAKE_CASE")]
        #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
        pub enum $name {
            $($(#[$vmeta])* $variant),+
        }
    };
}

pg_enum! {
    /// System and file-level access tiers. `Editor` is file-level only.
    Role => r#""Role""# {
        /// Full control, bypasses every check.
        Superadmin,
        /// Moderation and management.
        Admin,
        /// Read plus new versions, notes and tags (file-level grants only).
        Editor,
        /// Read.
        Viewer,
        /// Never more than viewer on what others share; owns and uploads files, creates no folders.
        Guest,
    }
}

impl Role {
    /// Numeric rank: higher means more access (`lib/permissions.ts#hasMinimumLevel`).
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::Superadmin => 5,
            Self::Admin => 4,
            Self::Editor => 3,
            Self::Viewer => 2,
            Self::Guest => 1,
        }
    }

    /// Whether this level satisfies `min`.
    #[must_use]
    pub const fn at_least(self, min: Self) -> bool {
        self.rank() >= min.rank()
    }
}

pg_enum! {
    /// File visibility.
    Visibility => r#""Visibility""# {
        /// Readable by anyone (anonymous as GUEST).
        Public,
        /// Readable only through ownership or grants.
        Private,
    }
}

pg_enum! {
    /// Background job kinds.
    JobType => r#""JobType""# {
        /// Scheduled maintenance pass.
        TtlExpiry,
        /// ZIP of several files.
        BulkArchive,
        /// Gzip derivative.
        Compression,
        /// Preview image.
        Thumbnail,
        /// Google Drive mirror operation.
        DriveSync,
        /// ClamAV scan (own queue lane).
        VirusScan,
    }
}

pg_enum! {
    /// Antivirus verdict of stored content.
    ScanStatus => r#""ScanStatus""# {
        /// Queued or scanning.
        Pending,
        /// No threat found.
        Clean,
        /// Threat found; blocked for everyone.
        Infected,
        /// Too large to scan.
        Skipped,
        /// Scan could not complete.
        Failed,
    }
}

pg_enum! {
    /// Sharing mode of a Drive mirror.
    DriveSharing => r#""DriveSharing""# {
        /// Only the owner.
        Private,
        /// Anyone with the link.
        Public,
    }
}

pg_enum! {
    /// Drive mirror state.
    DriveSyncStatus => r#""DriveSyncStatus""# {
        /// Waiting for the worker.
        Pending,
        /// Up to date.
        Synced,
        /// Last attempt failed.
        Error,
    }
}

pg_enum! {
    /// Job lifecycle.
    JobStatus => r#""JobStatus""# {
        /// Queued.
        Pending,
        /// Claimed by a worker.
        Running,
        /// Finished successfully.
        Completed,
        /// Failed, waiting for a retry.
        Failed,
        /// Attempts exhausted.
        DeadLetter,
    }
}

pg_enum! {
    /// What a share link points at.
    ShareLinkKind => r#""ShareLinkKind""# {
        /// One file.
        File,
        /// A folder subtree.
        Folder,
        /// An upload drop box.
        Request,
    }
}

pg_enum! {
    /// Logged share-link access event.
    ShareAccessEvent => r#""ShareAccessEvent""# {
        /// Opened or previewed.
        View,
        /// Downloaded.
        Download,
        /// Uploaded into a request link.
        Upload,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_ordering_matches_typescript() {
        assert!(Role::Superadmin.at_least(Role::Admin));
        assert!(Role::Editor.at_least(Role::Viewer));
        assert!(!Role::Guest.at_least(Role::Viewer));
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn enums_bind_and_decode_against_the_postgres_types(db: sqlx::PgPool) {
        let text = sqlx::query_scalar!(
            r#"SELECT $1::"JobType"::text AS "v!""#,
            JobType::VirusScan as JobType
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(text, "VIRUS_SCAN");
        let (role, status): (Role, ScanStatus) =
            sqlx::query_as(r#"SELECT 'EDITOR'::"Role", $1::"ScanStatus""#)
                .bind(ScanStatus::Infected)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!((role, status), (Role::Editor, ScanStatus::Infected));
    }

    #[test]
    fn enums_serialise_as_prisma_names() {
        assert_eq!(serde_json::to_value(JobType::VirusScan).unwrap(), "VIRUS_SCAN");
        assert_eq!(
            serde_json::to_value(JobStatus::DeadLetter).unwrap(),
            "DEAD_LETTER"
        );
        assert_eq!(serde_json::to_value(Role::Superadmin).unwrap(), "SUPERADMIN");
    }
}
