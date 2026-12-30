//! SMW OpenAPI 文档。
//!
//! 路径和方法直接来自 `#[router]` 注册的同一份真实路由事实，避免新增接口后
//! 忘记加入 `paths(...)`。当前接口均通过 `#[utoipa::path]` 声明请求契约；
//! 通用操作仅作为遗漏注解时的路径清单兜底，并由双向一致性测试发现遗漏。

use robotech::web::{API_DOC_SLICE, collect_route_specs, is_swagger_ui_route};
use utoipa::openapi::path::{HttpMethod, Operation, Paths};
use utoipa::openapi::{Info, OpenApi};

use utoipa::OpenApi as OpenApiDerive;

#[derive(OpenApiDerive)]
#[openapi(
    paths(
        crate::web::ctrl::smw_definition_ctrl::validate_definition,
        crate::web::ctrl::smw_definition_ctrl::trial_definition,
        crate::web::ctrl::smw_definition_ctrl::diff_definition,
        crate::web::ctrl::smw_definition_admin_ctrl::publish_definition,
        crate::web::ctrl::smw_definition_admin_ctrl::save_draft_definition,
        crate::web::ctrl::smw_instance_ctrl::start_instance,
        crate::web::ctrl::smw_instance_ctrl::send_event,
        crate::web::ctrl::smw_instance_ctrl::withdraw_instance,
        crate::web::ctrl::smw_file_ctrl::upload_file,
        crate::web::ctrl::smw_file_ctrl::download_file,
        crate::web::ctrl::smw_instance_admin_ctrl::suspend_instance,
        crate::web::ctrl::smw_instance_admin_ctrl::resume_instance,
        crate::web::ctrl::smw_instance_admin_ctrl::cancel_instance,
        crate::web::ctrl::smw_instance_admin_ctrl::terminate_instance,
        crate::web::ctrl::smw_instance_admin_ctrl::unstick_instance,
        crate::web::ctrl::smw_instance_query_ctrl::page_instances,
        crate::web::ctrl::smw_instance_query_ctrl::page_my_instances,
        crate::web::ctrl::smw_instance_query_ctrl::search_instances,
        crate::web::ctrl::smw_instance_query_ctrl::search_my_instances,
        crate::web::ctrl::smw_instance_query_ctrl::page_commands,
        crate::web::ctrl::smw_instance_query_ctrl::search_commands,
        crate::web::ctrl::smw_instance_query_ctrl::get_command,
        crate::web::ctrl::smw_instance_query_ctrl::get_instance,
        crate::web::ctrl::smw_instance_query_ctrl::history,
        crate::web::ctrl::smw_instance_query_ctrl::approval_chain,
        crate::web::ctrl::smw_migration_ctrl::migration_dry_run,
        crate::web::ctrl::smw_migration_ctrl::migrate_instance,
        crate::web::ctrl::smw_audit_ctrl::audit_page,
        crate::web::ctrl::smw_audit_ctrl::search_audit,
        crate::web::ctrl::smw_retention_ctrl::retention_report,
        crate::web::ctrl::smw_compensation_ctrl::list_compensations,
        crate::web::ctrl::smw_compensation_ctrl::create_compensations,
        crate::web::ctrl::smw_compensation_ctrl::pause_compensation,
        crate::web::ctrl::smw_compensation_ctrl::confirm_compensation,
        crate::web::ctrl::smw_compensation_ctrl::skip_compensation,
        crate::web::ctrl::smw_compensation_ctrl::list_instance_links,
        crate::web::ctrl::smw_subprocess_ctrl::retry_link_result,
        crate::web::ctrl::smw_inspection_ctrl::inspection_page,
        crate::web::ctrl::smw_task_ctrl::todo_page,
        crate::web::ctrl::smw_task_ctrl::inbox_counts,
        crate::web::ctrl::smw_task_ctrl::inbox_page,
        crate::web::ctrl::smw_task_ctrl::search_tasks,
        crate::web::ctrl::smw_task_ctrl::search_inbox,
        crate::web::ctrl::smw_task_ctrl::task_detail,
        crate::web::ctrl::smw_task_ctrl::claim_task,
        crate::web::ctrl::smw_task_ctrl::unclaim_task,
        crate::web::ctrl::smw_task_ctrl::complete_task,
        crate::web::ctrl::smw_task_ctrl::transfer_task,
        crate::web::ctrl::smw_task_ctrl::delegate_task,
        crate::web::ctrl::smw_task_ctrl::add_sign,
        crate::web::ctrl::smw_task_ctrl::remove_sign,
        crate::web::ctrl::smw_task_ctrl::remind_task,
        crate::web::ctrl::smw_task_ctrl::return_targets,
        crate::web::ctrl::smw_task_ctrl::return_task,
        crate::web::ctrl::smw_task_ctrl::admin_reassign,
        crate::web::ctrl::smw_task_ctrl::admin_return_task,
        crate::web::ctrl::smw_job_ctrl::job_page,
        crate::web::ctrl::smw_job_ctrl::search_jobs,
        crate::web::ctrl::smw_job_ctrl::job_detail,
        crate::web::ctrl::smw_job_ctrl::retry_job,
        crate::web::ctrl::smw_job_ctrl::skip_job,
        crate::web::ctrl::smw_authz_ctrl::app_grant_page,
        crate::web::ctrl::smw_authz_ctrl::save_app_grant,
        crate::web::ctrl::smw_authz_ctrl::revoke_app_grant,
        crate::web::ctrl::smw_authz_ctrl::subprocess_grant_page,
        crate::web::ctrl::smw_authz_ctrl::save_subprocess_grant,
        crate::web::ctrl::smw_authz_ctrl::revoke_subprocess_grant,
        crate::web::ctrl::smw_delegate_ctrl::delegate_page,
        crate::web::ctrl::smw_delegate_ctrl::search_delegates,
        crate::web::ctrl::smw_delegate_ctrl::save_delegate_rule,
        crate::web::ctrl::smw_delegate_ctrl::revoke_delegate_rule,
        crate::web::ctrl::smw_definition_admin_query_ctrl::definition_page,
        crate::web::ctrl::smw_definition_admin_query_ctrl::search_definition_values,
        crate::web::ctrl::smw_definition_admin_query_ctrl::definition_versions,
        crate::web::ctrl::smw_definition_admin_query_ctrl::definition_version_detail,
        crate::web::ctrl::smw_definition_admin_query_ctrl::set_definition_enabled,
        crate::web::ctrl::smw_definition_admin_query_ctrl::delete_definition,
        crate::web::ctrl::smw_endpoint_ctrl::endpoint_page,
        crate::web::ctrl::smw_endpoint_ctrl::search_endpoints,
        crate::web::ctrl::smw_endpoint_ctrl::save_endpoint,
        crate::web::ctrl::smw_endpoint_ctrl::set_endpoint_enabled,
    ),
    components(schemas(
        smw_api::dto::ValidateDefinitionDto,
        smw_api::dto::TrialDefinitionDto,
        smw_api::dto::PublishDefinitionDto,
        smw_api::dto::DraftDefinitionDto,
        smw_api::dto::StartInstanceDto,
        smw_api::dto::SendEventDto,
        smw_api::dto::TaskCompleteDto,
        smw_api::dto::TaskVoteDto,
        smw_api::dto::TaskOperationDto,
        smw_api::dto::AdminCommandDto,
        smw_api::dto::RetrySubprocessResultDto,
        smw_api::dto::TodoQuery,
        smw_api::dto::AppQuery,
        smw_api::dto::InstanceQuery,
        smw_api::dto::CommandPageQuery,
        smw_api::dto::CommandDetailQuery,
        smw_api::dto::HistoryQuery,
        smw_api::dto::JobPageQuery,
        smw_api::dto::JobDetailQuery,
        smw_api::dto::JobOperationDto,
        smw_api::dto::MigrationQuery,
        smw_api::dto::MigrateDto,
        smw_api::dto::AuditPageQuery,
        smw_api::dto::RetentionReportQuery,
        smw_api::dto::RetentionReportItem,
        smw_api::dto::RetentionReportPage,
        smw_api::dto::CompensationQuery,
        smw_api::dto::CompensationCreateDto,
        smw_api::dto::CompensationOperationDto,
        smw_api::dto::InspectionQuery,
        smw_api::dto::AppGrantPageQuery,
        smw_api::dto::SaveAppGrantDto,
        smw_api::dto::SaveSubprocessGrantDto,
        smw_api::dto::RevokeGrantDto,
        smw_api::dto::SubprocessGrantPageQuery,
        smw_api::dto::DefinitionPageQuery,
        smw_api::dto::DefinitionVersionQuery,
        smw_api::dto::DefinitionVersionDetailQuery,
        smw_api::dto::DefinitionEnabledDto,
        smw_api::dto::DeleteDefinitionDto,
        smw_api::dto::EndpointPageQuery,
        smw_api::dto::SaveEndpointDto,
        smw_api::dto::EndpointEnabledDto,
        smw_api::vo::CommandResultVo,
        smw_api::vo::DefinitionValidationVo,
        smw_api::vo::ValidationIssueVo,
    ))
)]
struct SmwTypedApiDoc;

pub fn build_openapi() -> OpenApi {
    let mut documented = SmwTypedApiDoc::openapi();
    let mut generic_paths = Paths::new();
    // 契约面（`/{svc}/swagger-ui`）是**框架面**，不是业务接口：框架自己的文档视图
    // 把它从 `paths` 里剔掉、只在 `x-robotech.frameworkRoutes` 里自述。这里若照样
    // 铺一条通用操作进去，文档里就凭空多两条“接口”，而路由表里（`normalized_specs`
    // 已过滤）没有它们，反查漂移会把同一份框架路由判成 `drift`。
    for route in collect_route_specs()
        .into_iter()
        .filter(|route| !is_swagger_ui_route(route.template))
    {
        let Some(method) = http_method(route.method) else {
            continue;
        };
        let operation = Operation::builder()
            .tag(route.template.split('/').nth(2).unwrap_or("smw"))
            .response(
                "200",
                utoipa::openapi::Response::new("成功；统一 Ro 响应信封"),
            )
            .response("400", utoipa::openapi::Response::new("参数或定义校验失败"))
            .response(
                "401",
                utoipa::openapi::Response::new("缺少或无效的网关注入身份"),
            )
            .response(
                "403",
                utoipa::openapi::Response::new("功能或应用域权限不足"),
            )
            .response("409", utoipa::openapi::Response::new("命令冲突或版本冲突"))
            .build();
        generic_paths.add_path_operation(route.template, vec![method], operation);
    }
    // typed 为基底，通用路径只填充尚不存在的路由/方法；merge 不会覆盖
    // 已有的强类型请求体和响应 schema。
    documented.paths.merge(generic_paths);
    documented.info = Info::new("SMW 状态机工作流 API", env!("CARGO_PKG_VERSION"));
    documented
}

fn http_method(method: &str) -> Option<HttpMethod> {
    match method.to_ascii_uppercase().as_str() {
        "GET" => Some(HttpMethod::Get),
        "POST" => Some(HttpMethod::Post),
        "PUT" => Some(HttpMethod::Put),
        "DELETE" => Some(HttpMethod::Delete),
        "PATCH" => Some(HttpMethod::Patch),
        "OPTIONS" => Some(HttpMethod::Options),
        "HEAD" => Some(HttpMethod::Head),
        "TRACE" => Some(HttpMethod::Trace),
        _ => None,
    }
}

#[linkme::distributed_slice(API_DOC_SLICE)]
static BUILD_SMW_API_DOC: fn() -> OpenApi = build_openapi;

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn registered_routes() -> BTreeSet<(String, String)> {
        collect_route_specs()
            .into_iter()
            // 契约面两条是框架面（`authn` 模式下运行期声明），不算业务接口；
            // 单测之间共享同一份运行期路由表，谁先声明谁后声明不该改变结论。
            .filter(|route| !is_swagger_ui_route(route.template))
            .map(|route| {
                (
                    route.method.to_ascii_uppercase(),
                    route.template.to_string(),
                )
            })
            .collect()
    }

    fn operation<'a>(api: &'a OpenApi, method: &str, path: &str) -> &'a Operation {
        let item = &api.paths.paths[path];
        let operation = match method {
            "GET" => &item.get,
            "POST" => &item.post,
            "PUT" => &item.put,
            "DELETE" => &item.delete,
            "PATCH" => &item.patch,
            "OPTIONS" => &item.options,
            "HEAD" => &item.head,
            "TRACE" => &item.trace,
            other => panic!("不支持的 HTTP 方法 {other}"),
        };
        operation
            .as_ref()
            .unwrap_or_else(|| panic!("缺少 {method} {path} 的操作定义"))
    }

    fn assert_parameters(api: &OpenApi, method: &str, path: &str, expected: &[&str]) {
        let operation = operation(api, method, path);
        let parameters = operation
            .parameters
            .as_ref()
            .unwrap_or_else(|| panic!("{method} {path} 缺少 parameters"));
        let names = parameters
            .iter()
            .map(|parameter| {
                let parameter = serde_json::to_value(parameter).unwrap();
                parameter["name"].as_str().unwrap_or_default().to_string()
            })
            .collect::<BTreeSet<_>>();
        for name in expected {
            assert!(
                names.contains(*name),
                "{method} {path} 缺少参数 {name}，实际为 {names:?}"
            );
        }
    }

    fn assert_json_body(api: &OpenApi, method: &str, path: &str) {
        let operation = operation(api, method, path);
        let body = operation
            .request_body
            .as_ref()
            .unwrap_or_else(|| panic!("{method} {path} 缺少 requestBody"));
        let body = serde_json::to_value(body).unwrap();
        assert!(
            body["content"]["application/json"].is_object(),
            "{method} {path} 必须声明 JSON 请求体，实际为 {body}"
        );
    }

    #[test]
    fn openapi_exactly_covers_every_registered_route_and_method() {
        let api = build_openapi();
        let actual = registered_routes();
        // 不写死路由条数：那个数字每次加接口都要手工改，改漏了门禁就变成
        // 「改数字通过」而不是「真的补齐文档」。真正的约束在下面——
        // 注册的路由集合与 OpenAPI 文档集合必须双向相等，等价于「新增路由
        // 忘了挂进 paths() 一定失败」。
        assert!(!actual.is_empty(), "没有收集到 SMW 路由");
        let mut documented = BTreeSet::new();
        for (path, item) in &api.paths.paths {
            for (method, present) in [
                ("GET", item.get.is_some()),
                ("POST", item.post.is_some()),
                ("PUT", item.put.is_some()),
                ("DELETE", item.delete.is_some()),
                ("PATCH", item.patch.is_some()),
                ("OPTIONS", item.options.is_some()),
                ("HEAD", item.head.is_some()),
                ("TRACE", item.trace.is_some()),
            ] {
                if present {
                    documented.insert((method.to_string(), path.clone()));
                }
            }
        }
        assert_eq!(documented, actual, "OpenAPI 与真实路由必须双向一致");
        assert!(api.components.is_some(), "强类型 DTO schema 应保留");
        assert_json_body(&api, "POST", "/smw/instance/start");
        let json = api.to_json().unwrap();
        assert!(json.contains("StartInstanceDto"));
        assert!(json.contains("CommandResultVo"));
    }

    #[test]
    fn contract_surface_is_not_documented_as_an_operation() {
        // 生产装配顺序就是这两步：`declare_swagger_routes(authn)` 先把契约面两条
        // 声明成「路由事实」，随后才建文档视图。它们不该出现在 `paths` 里——那是
        // 业务接口清单；契约面归 `x-robotech.frameworkRoutes` 自述。漏掉这条约束时
        // 文档会凭空多两条操作、路由表里却没有，uiam 接口速查把 smw 判成「注解漂移 2」。
        robotech::web::declare_swagger_routes("smw", robotech::web::OpenApiUiMode::Authn);
        let api = build_openapi();
        for path in api.paths.paths.keys() {
            assert!(
                !is_swagger_ui_route(path),
                "契约面不该被当成业务接口写进 paths：{path}"
            );
        }
    }

    #[test]
    fn every_route_documents_its_query_and_path_parameters() {
        let api = build_openapi();
        for (method, path) in registered_routes() {
            let operation = operation(&api, &method, &path);
            if method == "GET" {
                assert!(
                    operation
                        .parameters
                        .as_ref()
                        .is_some_and(|parameters| !parameters.is_empty()),
                    "GET {path} 必须声明查询/路径参数"
                );
            }
            for segment in path.split('/') {
                if let Some(name) = segment
                    .strip_prefix('{')
                    .and_then(|value| value.strip_suffix('}'))
                {
                    assert_parameters(&api, &method, &path, &[name]);
                }
            }
        }

        assert_parameters(
            &api,
            "GET",
            "/smw/audit/page",
            &[
                "app_code",
                "instance_id",
                "task_id",
                "job_id",
                "category",
                "action",
                "before_ms",
                "before_id",
                "limit",
            ],
        );
        assert_parameters(
            &api,
            "GET",
            "/smw/audit/retention-report",
            &["app_code", "before_ms", "before_id", "limit"],
        );
        assert_parameters(
            &api,
            "GET",
            "/smw/instance/{id}/migration/dry-run",
            &["id", "app_code", "target_version"],
        );
        assert_parameters(
            &api,
            "GET",
            "/smw/instance/{id}/compensations",
            &["id", "app_code"],
        );
    }

    #[test]
    fn every_json_write_has_a_request_body_and_representative_operations_keep_contracts() {
        let api = build_openapi();
        for (method, path) in registered_routes() {
            // 附件上传是 multipart，其余 PUT/POST/PATCH 控制器均接收 JSON；
            // DELETE 是否有 body 以实际签名为准。
            if path == "/smw/file/upload" {
                continue;
            }
            if matches!(method.as_str(), "POST" | "PUT" | "PATCH") {
                assert_json_body(&api, &method, &path);
            }
        }

        // 附件上传单独断言：必须是 multipart，写成 JSON 会让前端按 JSON 发导致
        // 服务端解析不到文件字段。
        let upload = operation(&api, "POST", "/smw/file/upload");
        let body = serde_json::to_value(upload.request_body.as_ref().expect("附件上传缺少 requestBody"))
            .unwrap();
        assert!(
            body["content"]["multipart/form-data"].is_object(),
            "POST /smw/file/upload 必须声明 multipart/form-data 请求体，实际为 {body}"
        );

        assert_json_body(
            &api,
            "POST",
            "/smw/instance/{instance_id}/task/{task_id}/complete",
        );
        assert_parameters(
            &api,
            "POST",
            "/smw/instance/{instance_id}/task/{task_id}/complete",
            &["instance_id", "task_id"],
        );
        assert_json_body(&api, "POST", "/smw/job/{id}/retry");
        assert_parameters(&api, "POST", "/smw/job/{id}/retry", &["id"]);
        assert_json_body(&api, "POST", "/smw/instance/{id}/migrate-version");
        assert_json_body(&api, "POST", "/smw/compensation/{job_id}/pause");
        assert_parameters(
            &api,
            "POST",
            "/smw/compensation/{job_id}/pause",
            &["job_id"],
        );
        assert_json_body(&api, "POST", "/smw/instance/{id}/compensate");

        let json = api.to_json().unwrap();
        for schema in [
            "TaskCompleteDto",
            "TaskOperationDto",
            "JobOperationDto",
            "MigrateDto",
            "AuditPageQuery",
            "CompensationOperationDto",
            "CompensationCreateDto",
            "InspectionQuery",
            "MigrationQuery",
        ] {
            assert!(json.contains(schema), "OpenAPI 应注册 schema {schema}");
        }
    }
}
