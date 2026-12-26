pub mod list_search;
pub mod smw_audit_ctrl;
pub mod smw_authz_ctrl;
pub mod smw_compensation_ctrl;
pub mod smw_definition_admin_ctrl;
pub mod smw_definition_admin_query_ctrl;
pub mod smw_definition_ctrl;
pub mod smw_delegate_ctrl;
pub mod smw_endpoint_ctrl;
pub mod smw_file_ctrl;
pub mod smw_inspection_ctrl;
pub mod smw_instance_admin_ctrl;
pub mod smw_instance_ctrl;
pub mod smw_instance_query_ctrl;
pub mod smw_job_ctrl;
pub mod smw_migration_ctrl;
pub mod smw_retention_ctrl;
pub mod smw_subprocess_ctrl;
pub mod smw_task_ctrl;

use crate::error::http_error;
use robotech::web::CtrlError;

pub use list_search::list_search;
pub use smw_audit_ctrl::{audit_page, search_audit};
pub use smw_authz_ctrl::{
    app_grant_page, revoke_app_grant, revoke_subprocess_grant, save_app_grant,
    save_subprocess_grant, subprocess_grant_page,
};
pub use smw_compensation_ctrl::{
    confirm_compensation, create_compensations, list_compensations, list_instance_links,
    pause_compensation, skip_compensation,
};
pub use smw_definition_admin_ctrl::{publish_definition, save_draft_definition};
pub use smw_definition_admin_query_ctrl::{
    definition_page, definition_version_detail, definition_versions, delete_definition,
    search_definition_values, search_definitions, set_definition_enabled,
};
pub use smw_definition_ctrl::{diff_definition, trial_definition, validate_definition};
pub use smw_file_ctrl::{download_file, upload_file};
pub use smw_delegate_ctrl::{
    delegate_page, revoke_delegate_rule, save_delegate_rule, search_delegates,
};
pub use smw_endpoint_ctrl::{
    endpoint_page, save_endpoint, search_endpoints, set_endpoint_enabled,
};
pub use smw_inspection_ctrl::inspection_page;
pub use smw_instance_admin_ctrl::{
    cancel_instance, resume_instance, suspend_instance, terminate_instance, unstick_instance,
};
pub use smw_instance_ctrl::{send_event, start_instance, withdraw_instance};
pub use smw_instance_query_ctrl::{
    approval_chain, get_command, get_instance, history, page_commands, page_instances,
    search_commands,
    page_my_instances, search_instances, search_my_instances,
};
pub use smw_job_ctrl::{job_detail, job_page, retry_job, search_jobs, skip_job};
pub use smw_migration_ctrl::{migrate_instance, migration_dry_run};
pub use smw_retention_ctrl::retention_report;
pub use smw_subprocess_ctrl::retry_link_result;
pub use smw_task_ctrl::{
    add_sign, admin_reassign, admin_return_task, claim_task, complete_task, delegate_task,
    inbox_counts, inbox_page, remind_task, remove_sign, return_targets, return_task, search_inbox,
    search_tasks, task_detail, todo_page, transfer_task, unclaim_task,
};

pub fn ensure_same_migration_request(
    command: &smw_api::mo::smw_command::Model,
    hash: &str,
) -> Result<(), CtrlError> {
    smw_runtime::command::ensure_same_request(&command.payload_hash, hash)
        .map_err(|_| http_error(smw_runtime::error::WorkflowError::CommandPayloadMismatch))
}
