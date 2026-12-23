//! Groups, members, managers and group file grants (R7.2; port of `actions/groups.ts`).

mod grants;
mod service;
mod types;

pub use grants::{file_group_grants, grant_group_role, revoke_group_role};
pub use service::{
    add_group_member, create_group, delete_group, get_group, list_groups, remove_group_member,
    set_group_manager, update_group,
};
pub use types::{
    FileGroupGrant, GroupDetail, GroupGrantInput, GroupMemberItem, GroupRef, GroupSummary, GroupsPage,
    ShareRole, group_description, group_name, parse_expiry,
};
