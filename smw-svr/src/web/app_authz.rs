//! HTTP 业务域授权。功能 URN 权限由网关判决，本模块只回答已认证主体
//! 是否能访问请求中的 `app_code`。二者不能互相替代。

use axum::body::Body;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use linkme::distributed_slice;
use robotech::api::Ro;
use robotech::cst::user_id_cst::USER_ID_HEADER_NAME;
use robotech::web::ROUTER_LAYER_SLICE;
use sea_orm::EntityTrait;
use serde_json::Value;
use smw_api::mo::{
    smw_command, smw_definition, smw_definition_version, smw_endpoint, smw_instance,
    smw_instance_link, smw_job, smw_task,
};
use smw_runtime::clock::{Clock, SystemClock};
use smw_runtime::grants::authorize_app;
use std::collections::HashMap;

use crate::config::is_dev_profile;
use crate::web::http_errors::{generic_resource_forbidden, is_instance_resource};

#[distributed_slice(ROUTER_LAYER_SLICE)]
static REQUIRE_APP_GRANT_LAYER: fn(Router) -> Router = require_app_grant_layer;

fn require_app_grant_layer(router: Router) -> Router {
    // 与身份中间件合并为同一注册项的先后顺序不稳定，因此这里自行读取已验证
    // 的用户头；缺少/非法身份仍返回 401，不依赖另一个 layer 的执行顺序。
    router.route_layer(axum::middleware::from_fn(require_app_grant))
}

pub async fn require_app_grant(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let response = require_app_grant_inner(request, next).await;
    crate::web::http_errors::normalize_response(&path, response).await
}

async fn require_app_grant_inner(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    if path.starts_with("/smw/authz/") {
        return next.run(request).await;
    }
    let identity = match crate::web::auth::verified_identity(request.headers()) {
        Ok(identity) => identity,
        Err(_) => return unauthorized("缺少或非法网关注入身份"),
    };
    let user_id = identity.user_id;
    if is_dev_profile() && user_id == 0 {
        return next.run(request).await;
    }

    let (mut parts, body) = request.into_parts();
    let bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(error) => return forbidden(&format!("无法读取请求体: {error}")),
    };
    let json: Option<Value> = if bytes.is_empty() {
        None
    } else {
        serde_json::from_slice(&bytes).ok()
    };
    let query: Option<Value> =
        serde_urlencoded::from_str::<HashMap<String, String>>(parts.uri.query().unwrap_or(""))
            .ok()
            .map(|values| serde_json::to_value(values).unwrap_or(Value::Null));
    let route = RouteRef::new(parts.method.as_str(), &path);
    let app_code = match resolve_app_code(&route, query.as_ref(), json.as_ref()).await {
        Ok(Some(value)) => Some(value),
        // 个人自助视图（本人待办、本人发起）天生跨应用：省略 app_code 表示
        // 按「本人已授权的应用并集」查询，授权由 runtime 侧按 smw_app_grant 收窄；
        // 一旦显式给出 app_code，仍要过应用域校验，避免借省略越权窥探他域。
        Ok(None) if is_self_service_cross_app(&route) => None,
        Ok(None) if is_instance_resource(&path) => return generic_resource_forbidden(),
        Ok(None) => return forbidden("请求缺少可校验的 app_code"),
        Err(error) => return forbidden(&format!("应用域资源校验失败: {error}")),
    };

    let db = match robotech::db::get_db_conn() {
        Ok(db) => db,
        Err(error) => {
            tracing::error!(error = %error, "应用域授权无法取得数据库连接");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(Ro::<()>::warn("授权服务暂不可用".into())),
            )
                .into_response();
        }
    };
    let actor = match crate::web::auth::current_actor(&parts.headers).await {
        Ok(actor) => actor,
        Err(error) => {
            tracing::error!(error = %error, "加载可信主体失败");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(Ro::<()>::warn("授权主体加载失败".into())),
            )
                .into_response();
        }
    };
    if let Some(app_code) = app_code.as_deref() {
        let now = SystemClock.now_ms();
        if let Err(error) = authorize_app(db.as_ref(), &actor, app_code, now).await {
            if error.code() == "SMW_APP_DOMAIN_FORBIDDEN" {
                return if is_instance_resource(&path) {
                    generic_resource_forbidden()
                } else {
                    forbidden("当前主体未被授权访问该业务应用域")
                };
            }
            tracing::error!(error = %error, "应用域授权查询失败");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(Ro::<()>::warn("授权查询失败".into())),
            )
            .into_response();
        }
    }
    parts.headers.insert(
        USER_ID_HEADER_NAME,
        user_id
            .to_string()
            .parse()
            .expect("十进制用户 ID 是合法 header"),
    );
    parts.headers.insert(
        crate::web::auth::ACTOR_SUBJECT_HEADER,
        identity.subject.parse().expect("已验证主体是合法 header"),
    );
    next.run(Request::from_parts(parts, Body::from(bytes)))
        .await
}

fn unauthorized(detail: &str) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(Ro::<()>::warn("未登录或身份缺失".into()).detail(Some(detail.into()))),
    )
        .into_response()
}

fn forbidden(detail: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(Ro::<()>::warn("应用域权限不足".into()).detail(Some(detail.into()))),
    )
        .into_response()
}

struct RouteRef {
    method: String,
    segments: Vec<String>,
}

impl RouteRef {
    fn new(method: &str, path: &str) -> Self {
        let segments = path
            .trim_matches('/')
            .split('/')
            .map(str::to_owned)
            .collect();
        Self {
            method: method.to_ascii_uppercase(),
            segments,
        }
    }

    /// `/smw/instance/{id}/...` 等资源 ID；不依赖参数名。
    fn segment_after(&self, parent: &str) -> Option<i64> {
        self.segments
            .windows(2)
            .find(|pair| pair[0] == parent)
            .and_then(|pair| pair[1].parse::<i64>().ok())
    }
}

/// 个人自助视图：本人待办、本人发起。这类视图天生跨应用，省略 app_code
/// 即「本人已授权应用的并集」，由 runtime 侧按 smw_app_grant 收窄数据面。
fn is_self_service_cross_app(route: &RouteRef) -> bool {
    if route.method != "GET" {
        return false;
    }
    let segments: Vec<&str> = route.segments.iter().map(String::as_str).collect();
    matches!(
        segments.as_slice(),
        ["smw", "inbox", "page"]
            | ["smw", "inbox", "counts"]
            | ["smw", "instance", "mine", "page"]
    )
}

async fn resolve_app_code(
    route: &RouteRef,
    query: Option<&Value>,
    body: Option<&Value>,
) -> anyhow::Result<Option<String>> {
    if route.method == "POST" && route.segments == ["smw", "instance", "start"] {
        return Ok(string_field(body, "app_code"));
    }
    if route.method == "POST"
        && (route.segments == ["smw", "definition", "validate"]
            || route.segments == ["smw", "definition", "trial"])
    {
        return Ok(body
            .as_ref()
            .and_then(|value| value.pointer("/definition/app_code"))
            .and_then(Value::as_str)
            .map(str::to_owned));
    }
    if route.method == "POST"
        && (route.segments == ["smw", "definition", "publish"]
            || route.segments == ["smw", "definition", "draft"])
    {
        return Ok(body
            .as_ref()
            .and_then(|value| value.pointer("/definition/app_code"))
            .and_then(Value::as_str)
            .map(str::to_owned));
    }
    if route.method == "POST" && route.segments == ["smw", "definition", "diff"] {
        let old = body
            .as_ref()
            .and_then(|value| value.pointer("/old/app_code"))
            .and_then(Value::as_str);
        let new = body
            .as_ref()
            .and_then(|value| value.pointer("/new/app_code"))
            .and_then(Value::as_str);
        return match (old, new) {
            (Some(old), Some(new)) if old == new => Ok(Some(old.to_owned())),
            (Some(_), Some(_)) => Ok(None),
            (Some(value), None) | (None, Some(value)) => Ok(Some(value.to_owned())),
            _ => Ok(None),
        };
    }

    // 路径中含资源 ID 时，以数据库真实归属为准；请求体/查询参数里的
    // app_code 不能选择另一个域来通过中间件。
    let db = robotech::db::get_db_conn()?;
    if route.segments.get(1).map(String::as_str) == Some("definition") {
        if route.segments.get(2).map(String::as_str) == Some("version") {
            if let Some(version_id) = route.segments.get(3).and_then(|id| id.parse::<i64>().ok()) {
                if let Some(version) = smw_definition_version::Entity::find_by_id(version_id)
                    .one(db.as_ref())
                    .await?
                {
                    if let Some(definition) =
                        smw_definition::Entity::find_by_id(version.definition_id)
                            .one(db.as_ref())
                            .await?
                    {
                        return Ok(Some(definition.app_code));
                    }
                }
            }
        } else if let Some(definition_id) =
            route.segments.get(2).and_then(|id| id.parse::<i64>().ok())
        {
            if let Some(definition) = smw_definition::Entity::find_by_id(definition_id)
                .one(db.as_ref())
                .await?
            {
                return Ok(Some(definition.app_code));
            }
        }
    }
    if route.segments.get(1).map(String::as_str) == Some("endpoint") {
        if let Some(endpoint_id) = route.segments.get(2).and_then(|id| id.parse::<i64>().ok()) {
            if let Some(endpoint) = smw_endpoint::Entity::find_by_id(endpoint_id)
                .one(db.as_ref())
                .await?
            {
                return Ok(Some(endpoint.app_code));
            }
        }
    }
    if let Some(instance_id) = route.segment_after("instance") {
        let instance = smw_instance::Entity::find_by_id(instance_id)
            .one(db.as_ref())
            .await?;
        return Ok(instance.map(|row| row.app_code));
    }
    if route.method == "POST"
        && route.segments.get(1).map(String::as_str) == Some("subprocess")
        && route.segments.get(2).map(String::as_str) == Some("link")
        && let Some(link_id) = route.segments.get(3).and_then(|id| id.parse::<i64>().ok())
        && let Some(link) = smw_instance_link::Entity::find_by_id(link_id)
            .one(db.as_ref())
            .await?
    {
        return Ok(Some(link.app_code));
    }
    if route.segments.get(1).map(String::as_str) == Some("command")
        && route.segments.get(2).is_some_and(|id| id != "page")
        && let Some(command_id) = route.segments.get(2).and_then(|id| id.parse::<i64>().ok())
        && let Some(command) = smw_command::Entity::find_by_id(command_id)
            .one(db.as_ref())
            .await?
    {
        return Ok(Some(command.app_code));
    }
    if route.segments.get(1).map(String::as_str) == Some("task") {
        if let Some(task_id) = route.segments.get(2).and_then(|id| id.parse::<i64>().ok()) {
            if let Some(task) = smw_task::Entity::find_by_id(task_id)
                .one(db.as_ref())
                .await?
            {
                return Ok(Some(task.app_code));
            }
        }
    }
    if route.segments.get(1).map(String::as_str) == Some("job")
        || route.segments.get(1).map(String::as_str) == Some("compensation")
    {
        if let Some(job_id) = route.segments.get(2).and_then(|id| id.parse::<i64>().ok()) {
            if let Some(job) = smw_job::Entity::find_by_id(job_id).one(db.as_ref()).await? {
                return Ok(Some(job.app_code));
            }
        }
    }

    Ok(string_field(query, "app_code").or_else(|| string_field(body, "app_code")))
}

fn string_field(value: Option<&Value>, field: &str) -> Option<String> {
    value
        .and_then(|value| value.get(field))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_extracts_ids_without_trusting_body_app_code() {
        let route = RouteRef::new("POST", "/smw/instance/123/task/456/complete");
        assert_eq!(route.segment_after("instance"), Some(123));
        let compensation = RouteRef::new("POST", "/smw/compensation/789/skip");
        assert_eq!(
            compensation.segments.get(1).map(String::as_str),
            Some("compensation")
        );
        assert_eq!(
            compensation
                .segments
                .get(2)
                .and_then(|v| v.parse::<i64>().ok()),
            Some(789)
        );
    }

    /// 只有「本人待办 / 本人发起」这三个 GET 允许省略 app_code；
    /// 其余实例类路径仍必须给出 app_code 或可解析的资源归属。
    #[test]
    fn self_service_cross_app_paths_are_allowlisted() {
        for path in [
            "/smw/inbox/page",
            "/smw/inbox/counts",
            "/smw/instance/mine/page",
        ] {
            assert!(
                is_self_service_cross_app(&RouteRef::new("GET", path)),
                "{path} 应当允许跨应用"
            );
        }
        for (method, path) in [
            ("POST", "/smw/inbox/page"),
            ("GET", "/smw/instance/page"),
            ("GET", "/smw/instance/123"),
            ("GET", "/smw/task/456"),
            ("POST", "/smw/instance/mine/page"),
        ] {
            assert!(
                !is_self_service_cross_app(&RouteRef::new(method, path)),
                "{method} {path} 不应被当作跨应用自助视图"
            );
        }
    }
}
