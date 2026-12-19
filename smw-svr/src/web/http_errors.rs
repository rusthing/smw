//! SMW HTTP 错误归一化。
//!
//! 保留现有 `Ro` 响应体，只修正工作流稳定错误码对应的 HTTP 状态，
//! 并把 Axum 提取器产生的纯文本 400 转成统一 JSON。该层只缓冲错误响应，
//! 不处理成功响应，也不改变健康检查、Swagger 或其他应用。

use axum::body::{Body, Bytes};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use robotech::api::Ro;
use serde_json::Value;

const MAX_ERROR_BODY: usize = 64 * 1024;

fn stable_error_code(body: &Value) -> Option<&str> {
    body.get("code")
        .and_then(Value::as_str)
        .filter(|code| code.starts_with("SMW_"))
        .or_else(|| {
            body.get("detail")
                .and_then(Value::as_str)?
                .split(|ch: char| !(ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_'))
                .find(|part| part.starts_with("SMW_"))
        })
}

fn status_for_code(code: &str) -> Option<StatusCode> {
    match code {
        "SMW_FORBIDDEN" | "SMW_APP_DOMAIN_FORBIDDEN" => Some(StatusCode::FORBIDDEN),
        "SMW_REVISION_CONFLICT"
        | "SMW_INVALID_INSTANCE_STATE"
        | "SMW_TASK_ALREADY_RESPONDED"
        | "SMW_COMMAND_IN_PROGRESS"
        | "SMW_COMMAND_PAYLOAD_MISMATCH"
        | "SMW_EVENT_UNHANDLED"
        | "SMW_UNHANDLED_EVENT" => Some(StatusCode::CONFLICT),
        "SMW_INSTANCE_NOT_FOUND" | "SMW_DEFINITION_NOT_FOUND" | "SMW_TASK_NOT_FOUND" => {
            Some(StatusCode::NOT_FOUND)
        }
        "SMW_DEFINITION_INVALID"
        | "SMW_INVALID_DEFINITION"
        | "SMW_INVALID_REQUEST"
        | "SMW_TASK_OPERATION_INVALID"
        | "SMW_FORM_INVALID" => Some(StatusCode::BAD_REQUEST),
        _ => None,
    }
}

pub(crate) fn is_instance_resource(path: &str) -> bool {
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    segments
        .windows(2)
        .any(|pair| pair[0] == "instance" && pair[1].parse::<u64>().is_ok())
}

fn generic_resource_body() -> Ro<()> {
    Ro::<()>::warn("应用域权限不足".into()).detail(Some("资源不存在或无权访问".into()))
}

pub(crate) fn generic_resource_forbidden() -> Response {
    (StatusCode::FORBIDDEN, axum::Json(generic_resource_body())).into_response()
}

fn validation_body(detail: String) -> Ro<()> {
    Ro::<()>::illegal_argument("请求参数格式错误".into()).detail(Some(detail))
}

/// 纯函数形式的错误改写，便于不依赖数据库测试。
///
/// 返回 `None` 表示保留原响应。
fn rewrite_error_body(
    path: &str,
    status: StatusCode,
    content_type: Option<&str>,
    bytes: &Bytes,
) -> Option<(StatusCode, Value)> {
    if !status.is_client_error() && !status.is_server_error() {
        return None;
    }
    if let Ok(body) = serde_json::from_slice::<Value>(bytes)
        && body.is_object()
    {
        let code = stable_error_code(&body).map(str::to_owned);
        if code.as_deref() == Some("SMW_APP_DOMAIN_FORBIDDEN") && is_instance_resource(path) {
            // 资源真实域与查询域不一致也不能与“资源不存在”产生不同响应。
            return Some((
                StatusCode::FORBIDDEN,
                serde_json::to_value(generic_resource_body()).ok()?,
            ));
        }
        if let Some(code) = code
            && let Some(expected) = status_for_code(&code)
            && expected != status
        {
            // 仅替换状态，不重写业务 msg/detail，保持前端现有错误展示。
            return Some((expected, body));
        }
        return None;
    }

    let is_text = content_type.is_none_or(|value| value.starts_with("text/plain"));
    let extraction_rejection = matches!(
        status,
        StatusCode::BAD_REQUEST
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
            | StatusCode::UNPROCESSABLE_ENTITY
    );
    if extraction_rejection && is_text {
        // 已存在实例可能通过域解析和授权，随后在 Query/Json 提取阶段失败；
        // 不存在的实例则在域解析阶段提前拒绝。统一这些框架提取错误，避免
        // 仅凭 400/422 与 403 的差异判断 ID 是否存在。
        if is_instance_resource(path) {
            return Some((
                StatusCode::FORBIDDEN,
                serde_json::to_value(generic_resource_body()).ok()?,
            ));
        }
        if status != StatusCode::BAD_REQUEST {
            return None;
        }
        let detail = String::from_utf8_lossy(bytes).trim().to_owned();
        return Some((
            StatusCode::BAD_REQUEST,
            serde_json::to_value(validation_body(detail)).ok()?,
        ));
    }
    None
}

/// 对已经生成的错误响应做 SMW 归一化；成功响应原样返回。
pub async fn normalize_response(path: &str, response: Response) -> Response {
    let status = response.status();
    if (!status.is_client_error() && !status.is_server_error())
        || (!path.starts_with("/smw/") && path != "/smw")
    {
        return response;
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let (parts, body) = response.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_ERROR_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return (status, "错误响应读取失败").into_response(),
    };
    let content_length = bytes.len();
    match rewrite_error_body(path, status, content_type.as_deref(), &bytes) {
        Some((expected, body)) => {
            let bytes = serde_json::to_vec(&body).expect("Ro<Value> 序列化不会失败");
            let rewritten_length = bytes.len();
            let mut response = Response::from_parts(parts, Body::from(bytes));
            *response.status_mut() = expected;
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            response.headers_mut().remove(header::TRANSFER_ENCODING);
            if let Ok(value) = HeaderValue::from_bytes(rewritten_length.to_string().as_bytes()) {
                response.headers_mut().insert(header::CONTENT_LENGTH, value);
            }
            response
        }
        None => {
            let mut response = Response::from_parts(parts, Body::from(bytes));
            if let Ok(value) = HeaderValue::from_bytes(content_length.to_string().as_bytes()) {
                response.headers_mut().insert(header::CONTENT_LENGTH, value);
            }
            response
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use serde_json::json;
    use smw_runtime::error::WorkflowError;

    async fn body_json(response: Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), MAX_ERROR_BODY)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn conflicts_and_forbidden_use_semantic_http_statuses() {
        let cases = [
            ("SMW_REVISION_CONFLICT", StatusCode::CONFLICT),
            ("SMW_INVALID_INSTANCE_STATE", StatusCode::CONFLICT),
            ("SMW_APP_DOMAIN_FORBIDDEN", StatusCode::FORBIDDEN),
        ];
        for (code, expected) in cases {
            let body =
                json!({"result": -2, "msg": "运行时错误", "detail": format!("{code}: failed")});
            let bytes = Bytes::from(serde_json::to_vec(&body).unwrap());
            let path = if code == "SMW_APP_DOMAIN_FORBIDDEN" {
                "/smw/definition/page"
            } else {
                "/smw/instance/1"
            };
            let response = rewrite_error(
                path,
                StatusCode::INTERNAL_SERVER_ERROR,
                Some("application/json"),
                &bytes,
            )
            .unwrap();
            assert_eq!(response.status(), expected, "{code}");
            let json = body_json(response).await;
            assert_eq!(json["detail"], format!("{code}: failed"));
        }
    }

    fn rewrite_error(
        path: &str,
        status: StatusCode,
        content_type: Option<&str>,
        bytes: &Bytes,
    ) -> Option<Response> {
        let (status, body) = rewrite_error_body(path, status, content_type, bytes)?;
        Some((status, axum::Json(body)).into_response())
    }

    #[tokio::test]
    async fn rewritten_errors_preserve_original_trace_headers() {
        let response = Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-request-id", "trace-123")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "result": -2,
                    "detail": "SMW_REVISION_CONFLICT: conflict"
                }))
                .unwrap(),
            ))
            .unwrap();
        let response = normalize_response("/smw/instance/1", response).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(response.headers()["x-request-id"], "trace-123");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        let bytes = axum::body::to_bytes(response.into_body(), MAX_ERROR_BODY)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            body["detail"]
                .as_str()
                .unwrap()
                .contains("SMW_REVISION_CONFLICT")
        );
    }

    #[tokio::test]
    async fn real_workflow_conflict_is_409_after_ctrl_error_conversion() {
        let response = crate::error::http_error(WorkflowError::RevisionConflict).into_response();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let response = normalize_response("/smw/instance/1", response).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let json = body_json(response).await;
        assert!(
            json["detail"]
                .as_str()
                .unwrap()
                .contains("SMW_REVISION_CONFLICT")
        );

        let response =
            crate::error::http_error(WorkflowError::UnhandledEvent("go".into())).into_response();
        let response = normalize_response("/smw/instance/1/event", response).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let json = body_json(response).await;
        assert!(
            json["detail"]
                .as_str()
                .unwrap()
                .contains("SMW_EVENT_UNHANDLED")
        );
    }

    #[tokio::test]
    async fn text_query_rejection_becomes_json_without_losing_detail() {
        let bytes =
            Bytes::from_static(b"Failed to deserialize query string: offset: invalid digit");
        let response = rewrite_error(
            "/smw/instance/page",
            StatusCode::BAD_REQUEST,
            Some("text/plain; charset=utf-8"),
            &bytes,
        )
        .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let json = body_json(response).await;
        assert_eq!(json["result"], -1);
        assert!(json["detail"].as_str().unwrap().contains("offset"));
    }

    #[tokio::test]
    async fn existing_and_missing_instance_app_code_failures_look_identical() {
        let bytes =
            Bytes::from_static(b"Failed to deserialize query string: missing field `app_code`");
        let response = rewrite_error(
            "/smw/instance/4250811163952009216",
            StatusCode::BAD_REQUEST,
            Some("text/plain; charset=utf-8"),
            &bytes,
        )
        .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let json = body_json(response).await;
        assert_eq!(json["msg"], "应用域权限不足");
        assert_eq!(json["detail"], "资源不存在或无权访问");
    }

    #[test]
    fn success_and_unknown_errors_are_not_rewritten() {
        let bytes = Bytes::from_static(br#"{"result":1}"#);
        assert!(
            rewrite_error(
                "/smw/instance/page",
                StatusCode::OK,
                Some("application/json"),
                &bytes
            )
            .is_none()
        );
        let bytes = Bytes::from_static(br#"{"result":-2,"detail":"SMW_UNKNOWN: x"}"#);
        assert!(
            rewrite_error(
                "/smw/instance/page",
                StatusCode::INTERNAL_SERVER_ERROR,
                Some("application/json"),
                &bytes
            )
            .is_none()
        );
    }
}
