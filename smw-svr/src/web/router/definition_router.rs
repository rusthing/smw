use axum::Router;
use axum::routing::{get, post};
use linkme::distributed_slice;
use robotech::web::{ROUTE_SPEC_SLICE, ROUTER_SLICE, RouteSpec};

use crate::web::ctrl::{
    add_sign, admin_reassign, admin_return_task, app_grant_page, audit_page, cancel_instance,
    download_file,
    claim_task, complete_task, confirm_compensation, create_compensations, definition_page,
    definition_version_detail, definition_versions, delegate_page, delegate_task,
    approval_chain, delete_definition, diff_definition, endpoint_page, get_command, get_instance, history,
    inbox_counts, inbox_page, inspection_page, job_detail, job_page, list_compensations,
    list_instance_links, migrate_instance, migration_dry_run, page_commands, page_instances,
    page_my_instances,
    pause_compensation, publish_definition, remind_task, remove_sign, resume_instance,
    retention_report, retry_job, retry_link_result, return_targets, return_task, revoke_app_grant,
    revoke_delegate_rule, revoke_subprocess_grant, save_app_grant, save_delegate_rule,
    save_draft_definition, save_endpoint, save_subprocess_grant, send_event,
    search_audit, search_definition_values, search_definitions, search_inbox, search_instances, search_my_instances,
    search_commands, search_delegates, search_endpoints, search_jobs, search_tasks,
    set_definition_enabled, set_endpoint_enabled,
    skip_compensation, skip_job, start_instance, subprocess_grant_page, suspend_instance,
    task_detail, terminate_instance, todo_page, transfer_task, trial_definition, unclaim_task,
    unstick_instance, upload_file, validate_definition, withdraw_instance,
};

const ROUTE_SPECS: &[RouteSpec] = &[
    RouteSpec {
        method: "POST",
        template: "/smw/file/upload",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/file/{ref_id}",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/validate",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/trial",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/diff",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/publish",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/draft",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/start",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/event",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/withdraw",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/suspend",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/resume",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/cancel",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/terminate",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/unstick",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/mine/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/mine/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/command/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/command/{id}",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}/history",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}/approval-chain",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}/migration/dry-run",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/migrate-version",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/audit/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/audit/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/job/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/command/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/delegate/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/endpoint/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/audit/retention-report",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}/compensations",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{id}/compensate",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/compensation/{job_id}/pause",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/compensation/{job_id}/confirm",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/compensation/{job_id}/skip",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{id}/links",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/subprocess/link/{id}/retry-result",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/inspection/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/task/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/task/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/inbox/search/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/inbox/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/inbox/counts",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/task/{id}",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/claim",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/unclaim",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/complete",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/transfer",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/delegate",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/add-sign",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/remove-sign",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/remind",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/instance/{instance_id}/task/{task_id}/return-targets",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/return",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/reassign",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/instance/{instance_id}/task/{task_id}/admin-return",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/job/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/job/{id}",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/job/{id}/retry",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/job/{id}/skip",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/authz/app/page",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/authz/app/save",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/authz/app/{id}/revoke",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/authz/subprocess/page",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/authz/subprocess/save",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/authz/subprocess/{id}/revoke",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/definition/page",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/definition/search/values",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/definition/{id}/versions",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/definition/version/{version_id}",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/{id}/enabled",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/definition/{id}/delete",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/delegate/page",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/delegate/save",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/delegate/{id}/revoke",
    },
    RouteSpec {
        method: "GET",
        template: "/smw/endpoint/page",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/endpoint/save",
    },
    RouteSpec {
        method: "POST",
        template: "/smw/endpoint/{id}/enabled",
    },
];

#[distributed_slice(ROUTE_SPEC_SLICE)]
static SMW_ROUTE_SPECS: fn() -> &'static [RouteSpec] = || ROUTE_SPECS;

#[distributed_slice(ROUTER_SLICE)]
static SMW_ROUTES: fn() -> Router = || {
    Router::new()
        .route("/smw/file/upload", post(upload_file))
        .route("/smw/file/{ref_id}", get(download_file))
        .route("/smw/definition/validate", post(validate_definition))
        .route("/smw/definition/trial", post(trial_definition))
        .route("/smw/definition/diff", post(diff_definition))
        .route("/smw/definition/publish", post(publish_definition))
        .route("/smw/definition/draft", post(save_draft_definition))
        .route("/smw/instance/start", post(start_instance))
        .route("/smw/instance/{id}/event", post(send_event))
        .route("/smw/instance/{id}/withdraw", post(withdraw_instance))
        .route("/smw/instance/{id}/suspend", post(suspend_instance))
        .route("/smw/instance/{id}/resume", post(resume_instance))
        .route("/smw/instance/{id}/cancel", post(cancel_instance))
        .route("/smw/instance/{id}/terminate", post(terminate_instance))
        .route("/smw/instance/{id}/unstick", post(unstick_instance))
        .route("/smw/instance/page", get(page_instances))
        .route("/smw/instance/mine/page", get(page_my_instances))
        .route("/smw/instance/search/page", get(search_instances))
        .route("/smw/instance/mine/search/page", get(search_my_instances))
        .route("/smw/command/page", get(page_commands))
        .route("/smw/command/{id}", get(get_command))
        .route("/smw/instance/{id}", get(get_instance))
        .route("/smw/instance/{id}/history", get(history))
        .route(
            "/smw/instance/{id}/approval-chain",
            get(approval_chain),
        )
        .route(
            "/smw/instance/{id}/migration/dry-run",
            get(migration_dry_run),
        )
        .route("/smw/instance/{id}/migrate-version", post(migrate_instance))
        .route("/smw/audit/page", get(audit_page))
        .route("/smw/audit/search/page", get(search_audit))
        .route("/smw/job/search/page", get(search_jobs))
        .route("/smw/command/search/page", get(search_commands))
        .route("/smw/delegate/search/page", get(search_delegates))
        .route("/smw/endpoint/search/page", get(search_endpoints))
        .route("/smw/audit/retention-report", get(retention_report))
        .route("/smw/instance/{id}/compensations", get(list_compensations))
        .route("/smw/instance/{id}/compensate", post(create_compensations))
        .route("/smw/compensation/{job_id}/pause", post(pause_compensation))
        .route(
            "/smw/compensation/{job_id}/confirm",
            post(confirm_compensation),
        )
        .route("/smw/compensation/{job_id}/skip", post(skip_compensation))
        .route("/smw/instance/{id}/links", get(list_instance_links))
        .route(
            "/smw/subprocess/link/{id}/retry-result",
            post(retry_link_result),
        )
        .route("/smw/inspection/page", get(inspection_page))
        .route("/smw/task/page", get(todo_page))
        .route("/smw/task/search/page", get(search_tasks))
        .route("/smw/inbox/search/page", get(search_inbox))
        .route("/smw/inbox/page", get(inbox_page))
        .route("/smw/inbox/counts", get(inbox_counts))
        .route("/smw/task/{id}", get(task_detail))
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/claim",
            post(claim_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/unclaim",
            post(unclaim_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/complete",
            post(complete_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/transfer",
            post(transfer_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/delegate",
            post(delegate_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/add-sign",
            post(add_sign),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/remove-sign",
            post(remove_sign),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/remind",
            post(remind_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/return-targets",
            get(return_targets),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/return",
            post(return_task),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/reassign",
            post(admin_reassign),
        )
        .route(
            "/smw/instance/{instance_id}/task/{task_id}/admin-return",
            post(admin_return_task),
        )
        .route("/smw/job/page", get(job_page))
        .route("/smw/job/{id}", get(job_detail))
        .route("/smw/job/{id}/retry", post(retry_job))
        .route("/smw/job/{id}/skip", post(skip_job))
        .route("/smw/authz/app/page", get(app_grant_page))
        .route("/smw/authz/app/save", post(save_app_grant))
        .route("/smw/authz/app/{id}/revoke", post(revoke_app_grant))
        .route("/smw/authz/subprocess/page", get(subprocess_grant_page))
        .route("/smw/authz/subprocess/save", post(save_subprocess_grant))
        .route(
            "/smw/authz/subprocess/{id}/revoke",
            post(revoke_subprocess_grant),
        )
        .route("/smw/definition/page", get(definition_page))
        .route("/smw/definition/search/page", get(search_definitions))
        .route("/smw/definition/search/values", get(search_definition_values))
        .route("/smw/definition/{id}/versions", get(definition_versions))
        .route(
            "/smw/definition/version/{version_id}",
            get(definition_version_detail),
        )
        .route("/smw/definition/{id}/enabled", post(set_definition_enabled))
        .route("/smw/definition/{id}/delete", post(delete_definition))
        .route("/smw/delegate/page", get(delegate_page))
        .route("/smw/delegate/save", post(save_delegate_rule))
        .route("/smw/delegate/{id}/revoke", post(revoke_delegate_rule))
        .route("/smw/endpoint/page", get(endpoint_page))
        .route("/smw/endpoint/save", post(save_endpoint))
        .route("/smw/endpoint/{id}/enabled", post(set_endpoint_enabled))
};
