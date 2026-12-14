//! 身份透传：登录、令牌与功能权限由网关统一负责。
//!
//! 用户身份沿用 `X-User-Id: <u64>`。已经通过网关认证的服务可以使用
//! `X-User-Id: service:<code>`，但 code 必须出现在本服务显式配置的可信服务
//! 白名单中。进入控制器前，数值头被规范化为 `0`，真实主体写入由本模块控制
//! 的内部头；外部传入的内部头一律丢弃，不能通过请求体或伪造头自报身份。

use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use linkme::distributed_slice;
use robotech::api::Ro;
use robotech::cst::user_id_cst::USER_ID_HEADER_NAME;
use robotech::web::ROUTER_LAYER_SLICE;
use std::collections::BTreeSet;
use std::sync::{OnceLock, RwLock};

pub const ACTOR_SUBJECT_HEADER: &str = "X-SMW-Actor-Subject";
/// 服务身份必须同时携带网关共享密钥；密钥只从环境变量读取，不写入配置快照。
pub const GATEWAY_SERVICE_TOKEN_HEADER: &str = "X-SMW-Gateway-Token";
pub const DEFAULT_GATEWAY_SERVICE_TOKEN_ENV: &str = "SMW_GATEWAY_SERVICE_TOKEN";

#[distributed_slice(ROUTER_LAYER_SLICE)]
static REQUIRE_IDENTITY_LAYER: fn(Router) -> Router = require_identity_layer;

fn require_identity_layer(router: Router) -> Router {
    router.route_layer(axum::middleware::from_fn(require_identity))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedIdentity {
    pub user_id: u64,
    pub subject: String,
}

impl VerifiedIdentity {
    pub fn is_service(&self) -> bool {
        self.subject.starts_with("service:")
    }
}

static TRUSTED_SERVICES: OnceLock<RwLock<BTreeSet<String>>> = OnceLock::new();
static GATEWAY_SERVICE_TOKEN: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn trusted_services_lock() -> &'static RwLock<BTreeSet<String>> {
    TRUSTED_SERVICES.get_or_init(|| RwLock::new(BTreeSet::new()))
}

fn gateway_service_token_lock() -> &'static RwLock<Option<String>> {
    GATEWAY_SERVICE_TOKEN.get_or_init(|| RwLock::new(None))
}

pub fn configure_gateway_service_token(token: Option<String>) {
    *gateway_service_token_lock()
        .write()
        .expect("网关服务密钥锁中毒") = token.filter(|value| !value.is_empty());
}

fn gateway_service_token() -> Option<String> {
    gateway_service_token_lock()
        .read()
        .expect("网关服务密钥锁中毒")
        .clone()
}

/// 启动装配时设置可信服务 code；配置项可写 `order-worker` 或
/// `service:order-worker`。空白名单表示禁止所有服务身份。
pub fn configure_trusted_services<I, S>(services: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let normalized = services
        .into_iter()
        .filter_map(|value| normalize_service_code(value.as_ref()))
        .collect();
    *trusted_services_lock().write().expect("可信服务配置锁中毒") = normalized;
}

fn trusted_services() -> BTreeSet<String> {
    trusted_services_lock()
        .read()
        .expect("可信服务配置锁中毒")
        .clone()
}

pub fn normalize_service_code(value: &str) -> Option<String> {
    let value = value.trim();
    let code = value.strip_prefix("service:").unwrap_or(value);
    if code.is_empty()
        || code.len() > 96
        || !code.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b':')
        })
        || code.starts_with(':')
        || code.ends_with(':')
        || code.contains("::")
    {
        return None;
    }
    Some(code.to_string())
}

pub fn parse_identity(
    headers: &HeaderMap,
    dev: bool,
    trusted_services: &BTreeSet<String>,
    configured_gateway_token: Option<&str>,
) -> Result<VerifiedIdentity, String> {
    if dev {
        return Ok(VerifiedIdentity {
            user_id: 0,
            subject: "user:0".into(),
        });
    }
    let value = headers
        .get(USER_ID_HEADER_NAME)
        .ok_or_else(|| format!("请求头缺少 {USER_ID_HEADER_NAME}：smw 只接受网关注入的身份"))?;
    let text = value
        .to_str()
        .map_err(|_| format!("请求头 {USER_ID_HEADER_NAME} 不是合法的 ASCII 文本"))?
        .trim();
    if let Ok(user_id) = text.parse::<u64>() {
        return Ok(VerifiedIdentity {
            user_id,
            subject: format!("user:{user_id}"),
        });
    }
    if let Some(code) = text.strip_prefix("service:") {
        verify_service_identity(
            code,
            headers
                .get(GATEWAY_SERVICE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok()),
            trusted_services,
            configured_gateway_token,
        )?;
        return Ok(VerifiedIdentity {
            user_id: 0,
            subject: format!("service:{code}"),
        });
    }
    Err(format!(
        "请求头 {USER_ID_HEADER_NAME} 应为 u64 或已授权的 service:<code>，实际收到 {text:?}"
    ))
}

fn verify_service_identity(
    raw_code: &str,
    supplied_token: Option<&str>,
    trusted_services: &BTreeSet<String>,
    configured_gateway_token: Option<&str>,
) -> Result<(), String> {
    let code = normalize_service_code(raw_code)
        .ok_or_else(|| format!("请求头 {USER_ID_HEADER_NAME} 的服务主体格式不合法"))?;
    if !trusted_services.contains(&code) {
        return Err(format!("服务主体 service:{code} 未列入可信网关白名单"));
    }
    let expected = configured_gateway_token
        .filter(|token| token.len() >= 32)
        .ok_or_else(|| "服务身份已启用，但网关共享密钥未配置或短于 32 字节".to_string())?;
    let supplied = supplied_token.ok_or_else(|| "服务身份缺少网关共享密钥头".to_string())?;
    if !constant_time_eq(supplied, expected) {
        return Err("服务身份的网关共享密钥无效".into());
    }
    Ok(())
}

pub fn verified_identity(headers: &HeaderMap) -> Result<VerifiedIdentity, String> {
    verified_identity_with_config(
        headers,
        crate::config::is_dev_profile(),
        &trusted_services(),
        gateway_service_token().as_deref(),
    )
}

fn verified_identity_with_config(
    headers: &HeaderMap,
    dev: bool,
    services: &BTreeSet<String>,
    token: Option<&str>,
) -> Result<VerifiedIdentity, String> {
    if !dev
        && headers
            .get(USER_ID_HEADER_NAME)
            .and_then(|v| v.to_str().ok())
            == Some("0")
        && let Some(subject) = headers
            .get(ACTOR_SUBJECT_HEADER)
            .and_then(|value| value.to_str().ok())
            .filter(|subject| subject.starts_with("service:"))
    {
        // 另一鉴权 layer 可能已把 X-User-Id 规范化为 0。内部主体头仍不是
        // 独立凭证：必须重新通过服务白名单与网关共享密钥校验。
        let code = subject.strip_prefix("service:").unwrap_or_default();
        verify_service_identity(
            code,
            headers
                .get(GATEWAY_SERVICE_TOKEN_HEADER)
                .and_then(|v| v.to_str().ok()),
            services,
            token,
        )?;
        return Ok(VerifiedIdentity {
            user_id: 0,
            subject: subject.to_string(),
        });
    }
    parse_identity(headers, dev, services, token)
}

/// 两层鉴权之间传递已经验证的身份，避免依赖 layer 注册顺序或重复解析原始头。
pub fn apply_verified_identity(
    headers: &mut HeaderMap,
    identity: &VerifiedIdentity,
) -> Result<(), String> {
    if identity.is_service() {
        let code = identity
            .subject
            .strip_prefix("service:")
            .ok_or_else(|| "服务主体格式不合法".to_string())?;
        verify_service_identity(
            code,
            headers
                .get(GATEWAY_SERVICE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok()),
            &trusted_services(),
            gateway_service_token().as_deref(),
        )?;
    }
    headers.remove(ACTOR_SUBJECT_HEADER);
    headers.insert(
        USER_ID_HEADER_NAME,
        HeaderValue::from_str(&identity.user_id.to_string()).expect("十进制用户 ID 是合法 header"),
    );
    headers.insert(
        ACTOR_SUBJECT_HEADER,
        HeaderValue::from_str(&identity.subject).expect("规范化主体是合法 header"),
    );
    Ok(())
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

/// 控制器读取当前主体。优先使用身份中间件写入的内部头；直接调用或测试
/// Router 未经过中间件时，仍会重新校验原始身份，不会把内部头当作唯一凭证。
pub async fn current_actor(
    headers: &HeaderMap,
) -> Result<smw_runtime::actor::ActorContext, smw_runtime::error::WorkflowError> {
    use smw_runtime::actor::{ActorContext, load_actor_context};
    if let Some(subject) = headers
        .get(ACTOR_SUBJECT_HEADER)
        .and_then(|value| value.to_str().ok())
        .filter(|subject| subject.starts_with("service:"))
        && headers
            .get(USER_ID_HEADER_NAME)
            .and_then(|v| v.to_str().ok())
            == Some("0")
    {
        // 内部主体头不是独立凭证；必须同时验证原始服务身份。两层中间件
        // 无论谁先执行，都会保留原始 X-User-Id 直到授权完成。
        let identity =
            verified_identity(headers).map_err(|_| smw_runtime::error::WorkflowError::Forbidden)?;
        if identity.is_service() && identity.subject == subject {
            return Ok(ActorContext::service(subject));
        }
    }
    let identity =
        verified_identity(headers).map_err(|_| smw_runtime::error::WorkflowError::Forbidden)?;
    if identity.is_service() {
        return Ok(ActorContext::service(identity.subject));
    }
    load_actor_context(identity.user_id).await
}

pub fn current_user_id(headers: &HeaderMap) -> Result<u64, robotech::web::CtrlError> {
    verified_identity(headers)
        .map(|identity| identity.user_id)
        .map_err(|detail| {
            let mut error = validator::ValidationError::new("invalid_identity");
            error.message = Some(detail.into());
            robotech::web::CtrlError::Validation(error)
        })
}

async fn require_identity(mut request: Request, next: Next) -> Response {
    let identity = match verified_identity(request.headers()) {
        Ok(identity) => identity,
        Err(detail) => return unauthorized(&detail),
    };
    if let Err(detail) = apply_verified_identity(request.headers_mut(), &identity) {
        return unauthorized(&detail);
    }
    request.extensions_mut().insert(identity);
    next.run(request).await
}

fn unauthorized(detail: &str) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(Ro::<()>::warn("未登录或身份缺失".to_string()).detail(Some(detail.to_string()))),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "test-gateway-token-0123456789abcdef";

    fn headers(user_id: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(user_id) = user_id {
            map.insert(USER_ID_HEADER_NAME, HeaderValue::from_str(user_id).unwrap());
        }
        map
    }

    fn service_headers(token: Option<&str>) -> HeaderMap {
        let mut map = headers(Some("service:order-worker"));
        if let Some(token) = token {
            map.insert(
                GATEWAY_SERVICE_TOKEN_HEADER,
                HeaderValue::from_str(token).unwrap(),
            );
        }
        map
    }

    fn services() -> BTreeSet<String> {
        BTreeSet::from(["order-worker".to_string()])
    }

    #[test]
    fn dev_overrides_supplied_identity() {
        let identity =
            parse_identity(&headers(Some("123")), true, &services(), Some(TOKEN)).unwrap();
        assert_eq!(identity.subject, "user:0");
        let identity = parse_identity(
            &headers(Some("service:evil")),
            true,
            &services(),
            Some(TOKEN),
        )
        .unwrap();
        assert_eq!(identity.subject, "user:0");
    }

    #[test]
    fn prod_requires_valid_identity() {
        assert!(parse_identity(&headers(None), false, &services(), Some(TOKEN)).is_err());
        assert!(
            parse_identity(
                &headers(Some("not-a-number")),
                false,
                &services(),
                Some(TOKEN)
            )
            .is_err()
        );
        assert_eq!(
            parse_identity(&headers(Some("10086")), false, &services(), Some(TOKEN))
                .unwrap()
                .subject,
            "user:10086"
        );
    }

    #[test]
    fn service_identity_requires_trusted_code_and_gateway_token() {
        let identity = parse_identity(
            &service_headers(Some(TOKEN)),
            false,
            &services(),
            Some(TOKEN),
        )
        .unwrap();
        assert_eq!(identity.user_id, 0);
        assert_eq!(identity.subject, "service:order-worker");
        assert!(parse_identity(&service_headers(None), false, &services(), Some(TOKEN)).is_err());
        assert!(
            parse_identity(
                &service_headers(Some("wrong")),
                false,
                &services(),
                Some(TOKEN)
            )
            .is_err()
        );
        assert!(parse_identity(&service_headers(Some(TOKEN)), false, &services(), None).is_err());
        assert!(
            parse_identity(
                &headers(Some("service:other-worker")),
                false,
                &services(),
                Some(TOKEN)
            )
            .is_err()
        );
        assert!(
            parse_identity(
                &headers(Some("service:order-worker:admin")),
                false,
                &services(),
                Some(TOKEN)
            )
            .is_err()
        );
        assert!(
            parse_identity(
                &headers(Some("service:Order-Worker")),
                false,
                &services(),
                Some(TOKEN)
            )
            .is_err()
        );
    }

    #[test]
    fn normalized_service_header_still_requires_token_and_whitelist() {
        let mut headers = headers(Some("0"));
        headers.insert(
            ACTOR_SUBJECT_HEADER,
            HeaderValue::from_static("service:order-worker"),
        );
        headers.insert(
            GATEWAY_SERVICE_TOKEN_HEADER,
            HeaderValue::from_str(TOKEN).unwrap(),
        );
        let identity =
            verified_identity_with_config(&headers, false, &services(), Some(TOKEN)).unwrap();
        assert_eq!(identity.subject, "service:order-worker");

        let mut forged = headers.clone();
        forged.insert(
            ACTOR_SUBJECT_HEADER,
            HeaderValue::from_static("service:other-worker"),
        );
        assert!(verified_identity_with_config(&forged, false, &services(), Some(TOKEN)).is_err());
        assert!(
            verified_identity_with_config(
                &headers,
                false,
                &services(),
                Some("different-token-0123456789abcdef")
            )
            .is_err()
        );
        let mut no_token = headers;
        no_token.remove(GATEWAY_SERVICE_TOKEN_HEADER);
        assert!(verified_identity_with_config(&no_token, false, &services(), Some(TOKEN)).is_err());
    }

    #[test]
    fn service_code_normalization_is_strict() {
        assert_eq!(
            normalize_service_code("service:order-worker"),
            Some("order-worker".into())
        );
        assert_eq!(normalize_service_code("a..b"), Some("a..b".into()));
        assert!(normalize_service_code("a b").is_none());
        assert!(normalize_service_code("a\nb").is_none());
        assert!(normalize_service_code("service:").is_none());
    }
}
