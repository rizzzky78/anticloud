//! Per-user and folder shares and the shared views (R7.1/R7.3; port of `actions/roles.ts`
//! file grants, the folder-share actions of `actions/folders.ts` and `lib/shares.ts`).

mod common;
mod file_grants;
mod folder_shares;
mod views;

pub(crate) use common::bump_search_epoch;
pub use common::{ShareRequest, ShareRole};
pub use file_grants::{
    FilePermissionEntry, PermissionGrantor, PermissionUser, file_permissions, grant_file_role, leave_share,
    revoke_file_role,
};
pub use folder_shares::{
    FolderShareInput, FolderShareItem, ShareTarget, list_folder_shares, revoke_folder_share, share_folder,
};
pub use views::{
    SharedByMeEntry, SharedFolderEntry, SharedWithMeEntry, list_folders_shared_with_me, list_shared_by_me,
    list_shared_with_me,
};
