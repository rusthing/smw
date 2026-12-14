use axum::Json;
use axum::extract::Path;
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::TransactionTrait;
use serde_json::{Value, json};
use smw_api::dto::{MigrateDto, MigrationMappings, MigrationQuery};
use smw_runtime::clock::{IdWorkerGenerator, SystemClock};
use smw_runtime::command::request_fingerprint;
use smw_runtime::runtime::WorkflowRuntime;
use smw_runtime::store::{self, NewCommand};
use smw_runtime::{error::WorkflowError, version_migration};

use crate::error::http_error;

#[utoipa::path(
    get,
    path = "/smw/instance/{id}/migration/dry-run",
    params(
        MigrationQuery,
        ("id" = String, Path, description = "实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn migration_dry_run(
    Path(instance_id): Path<U64>,
    axum::extract::Query(query): axum::extract::Query<MigrationQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let mappings = match query.mappings.as_deref().map(str::trim) {
        None | Some("") => MigrationMappings::default(),
        Some(raw) => serde_json::from_str::<MigrationMappings>(raw).map_err(|error| {
            let mut validation = validator::ValidationError::new("SMW_INVALID_MIGRATION_MAPPINGS");
            validation.message = Some(format!("mappings 必须是合法 JSON 对象: {error}").into());
            CtrlError::Validation(validation)
        })?,
    };
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let report = version_migration::dry_run_with_mappings(
        db.as_ref(),
        &query.app_code,
        instance_id.value() as i64,
        query.target_version,
        &mappings,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("迁移预检完成".into()).extra(Some(
        json!({
            "compatible": report.compatible,
            "issues": report.issues,
            "active_states": report.active_states,
            "task_count": report.task_count,
            "timer_count": report.timer_count,
        }),
    ))))
}

#[utoipa::path(
    post,
    path = "/smw/instance/{id}/migrate-version",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = MigrateDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn migrate_instance(
    headers: HeaderMap,
    Path(instance_id): Path<U64>,
    Json(dto): Json<MigrateDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    // 网关按「版本迁移 / modify」独立权限点授权；dry-run 使用单独的 query 权限。
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    if dto.reason.as_deref().unwrap_or("").trim().is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("版本迁移必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let now = runtime.now_ms_for_worker();
    let mappings = dto.mappings.clone().unwrap_or_default();
    let request_value = json!({
        "instance_id": instance_id.to_string(),
        "target_version": dto.target_version,
        "reason": dto.reason,
        "mappings": mappings,
    });
    let hash = request_fingerprint(&request_value)
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let existing = store::find_command(&tx, &dto.app_code, &dto.command_id)
        .await
        .map_err(http_error)?;
    if let Some(existing) = existing {
        crate::web::ctrl::ensure_same_migration_request(&existing, &hash)?;
        let _ = tx.rollback().await;
        return Ok(Json(
            Ro::success("迁移命令已处理".into()).extra(existing.result_json),
        ));
    }
    let command = store::insert_command(
        &tx,
        NewCommand {
            id: runtime.next_id_for_admin().map_err(http_error)?,
            app_code: &dto.app_code,
            command_id: &dto.command_id,
            command_type: 25,
            expected_revision: None,
            payload_hash: &hash,
            request_json: request_value,
            operator_id: actor.user_id as i64,
            actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
            source: "version_migration",
            now_ms: now,
        },
    )
    .await
    .map_err(http_error)?
    .ok_or_else(|| http_error(WorkflowError::CommandInProgress))?;
    let result = version_migration::execute_migration_with_mappings(
        &tx,
        &dto.app_code,
        instance_id.value() as i64,
        dto.target_version,
        &mappings,
        &actor,
        Some(command.id),
        runtime.next_id_for_admin().map_err(http_error)?,
    )
    .await;
    match result {
        Ok(result) => {
            store::finish_command(
                &tx,
                &command,
                instance_id.value() as i64,
                result.clone(),
                now,
            )
            .await
            .map_err(http_error)?;
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            Ok(Json(Ro::success("版本迁移完成".into()).extra(Some(result))))
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(http_error(error))
        }
    }
}
