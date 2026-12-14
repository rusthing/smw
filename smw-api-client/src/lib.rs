//! SMW HTTP 客户端。
//!
//! 客户端只负责 HTTP 契约，不持有数据库连接，也不重复实现工作流语义。
//! 实例、任务等大整数 ID 在公开方法中使用十进制字符串，调用方应原样传递。

use std::fmt;

use reqwest::{Client as HttpClient, Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use smw_api::dto::command::{SendEventDto, StartInstanceDto, TaskCompleteDto, TaskOperationDto};
use smw_api::dto::definition::{PublishDefinitionDto, ValidateDefinitionDto};
use smw_api::vo::command::{CommandResultVo, DefinitionValidationVo};

pub use smw_api;

#[derive(Debug, Clone, Deserialize)]
struct Ro<T> {
    result: i32,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    msg: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    extra: Option<Option<T>>,
}

/// SMW 客户端错误；保留 HTTP 状态和服务端业务错误码，便于调用方映射 401/403/冲突。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmwClientError {
    pub status: Option<StatusCode>,
    pub code: String,
    pub message: String,
}

impl SmwClientError {
    fn transport(error: reqwest::Error) -> Self {
        Self {
            status: error.status(),
            code: "SMW_HTTP_TRANSPORT".into(),
            message: error.to_string(),
        }
    }
}

impl fmt::Display for SmwClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SmwClientError {}

pub type SmwClientResult<T> = Result<T, SmwClientError>;

#[derive(Debug, Clone)]
pub struct SmwClient {
    http: HttpClient,
    base_url: Url,
    /// 经网关访问时注入的身份/追踪头；不得在客户端伪造生产用户 ID。
    headers: reqwest::header::HeaderMap,
}

impl SmwClient {
    /// `base_url` 可以是服务根地址，也可以包含网关前缀。
    pub fn new(base_url: impl AsRef<str>) -> SmwClientResult<Self> {
        Self::with_http(base_url, HttpClient::new())
    }

    pub fn with_http(base_url: impl AsRef<str>, http: HttpClient) -> SmwClientResult<Self> {
        let mut base_url = Url::parse(base_url.as_ref()).map_err(|error| SmwClientError {
            status: None,
            code: "SMW_INVALID_BASE_URL".into(),
            message: error.to_string(),
        })?;
        if !base_url.path().ends_with('/') {
            base_url
                .path_segments_mut()
                .map_err(|_| SmwClientError {
                    status: None,
                    code: "SMW_INVALID_BASE_URL".into(),
                    message: "基础 URL 不能是 cannot-be-a-base".into(),
                })?
                .push("");
        }
        Ok(Self {
            http,
            base_url,
            headers: reqwest::header::HeaderMap::new(),
        })
    }

    /// 添加网关注入的 Authorization 等头；不要在浏览器端保存长期密钥。
    pub fn with_header(mut self, name: &str, value: &str) -> SmwClientResult<Self> {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|error| {
            SmwClientError {
                status: None,
                code: "SMW_INVALID_HEADER".into(),
                message: error.to_string(),
            }
        })?;
        let value =
            reqwest::header::HeaderValue::from_str(value).map_err(|error| SmwClientError {
                status: None,
                code: "SMW_INVALID_HEADER".into(),
                message: error.to_string(),
            })?;
        self.headers.insert(name, value);
        Ok(self)
    }

    pub async fn validate_definition(
        &self,
        definition: Value,
    ) -> SmwClientResult<DefinitionValidationVo> {
        self.post(
            "/smw/definition/validate",
            &ValidateDefinitionDto { definition },
        )
        .await
    }

    pub async fn publish_definition(
        &self,
        command_id: impl Into<String>,
        definition: Value,
        remark: Option<String>,
    ) -> SmwClientResult<Value> {
        self.post(
            "/smw/definition/publish",
            &PublishDefinitionDto {
                command_id: command_id.into(),
                definition,
                remark,
            },
        )
        .await
    }

    pub async fn start_instance(
        &self,
        request: &StartInstanceDto,
    ) -> SmwClientResult<CommandResultVo> {
        self.post("/smw/instance/start", request).await
    }

    pub async fn send_event(
        &self,
        instance_id: &str,
        request: &SendEventDto,
    ) -> SmwClientResult<CommandResultVo> {
        self.post(
            &format!("/smw/instance/{}/event", path_segment(instance_id)?),
            request,
        )
        .await
    }

    pub async fn instance_detail(
        &self,
        app_code: &str,
        instance_id: &str,
    ) -> SmwClientResult<Value> {
        self.get(&format!(
            "/smw/instance/{}?app_code={}",
            path_segment(instance_id)?,
            query(app_code)
        ))
        .await
    }

    pub async fn task_page(
        &self,
        app_code: &str,
        status: &str,
        limit: u32,
    ) -> SmwClientResult<Value> {
        self.get(&format!(
            "/smw/task/page?app_code={}&status={}&limit={limit}",
            query(app_code),
            query(status)
        ))
        .await
    }

    pub async fn claim_task(
        &self,
        instance_id: &str,
        task_id: &str,
        request: &TaskOperationDto,
    ) -> SmwClientResult<Value> {
        self.task_operation(instance_id, task_id, "claim", request)
            .await
    }

    pub async fn unclaim_task(
        &self,
        instance_id: &str,
        task_id: &str,
        request: &TaskOperationDto,
    ) -> SmwClientResult<Value> {
        self.task_operation(instance_id, task_id, "unclaim", request)
            .await
    }

    pub async fn complete_task(
        &self,
        instance_id: &str,
        task_id: &str,
        request: &TaskCompleteDto,
    ) -> SmwClientResult<Value> {
        self.post(
            &format!(
                "/smw/instance/{}/task/{}/complete",
                path_segment(instance_id)?,
                path_segment(task_id)?
            ),
            request,
        )
        .await
    }

    async fn task_operation(
        &self,
        instance_id: &str,
        task_id: &str,
        operation: &str,
        request: &TaskOperationDto,
    ) -> SmwClientResult<Value> {
        self.post(
            &format!(
                "/smw/instance/{}/task/{}/{}",
                path_segment(instance_id)?,
                path_segment(task_id)?,
                operation
            ),
            request,
        )
        .await
    }

    pub async fn post<T: DeserializeOwned, B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
    ) -> SmwClientResult<T> {
        self.request(Method::POST, path, Some(body)).await
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> SmwClientResult<T> {
        self.request(Method::GET, path, None::<&()>).await
    }

    async fn request<T: DeserializeOwned, B: Serialize + ?Sized>(
        &self,
        method: Method,
        path: &str,
        body: Option<&B>,
    ) -> SmwClientResult<T> {
        let url = self
            .base_url
            .join(path.trim_start_matches('/'))
            .map_err(|error| SmwClientError {
                status: None,
                code: "SMW_INVALID_PATH".into(),
                message: error.to_string(),
            })?;
        let mut request = self.http.request(method, url).headers(self.headers.clone());
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await.map_err(SmwClientError::transport)?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(SmwClientError::transport)?;
        let envelope: Ro<T> = serde_json::from_slice(&bytes).map_err(|error| SmwClientError {
            status: Some(status),
            code: "SMW_BAD_RESPONSE".into(),
            message: format!("响应不是有效 Ro JSON: {error}"),
        })?;
        if !status.is_success() || envelope.result != 1 {
            let message = envelope
                .detail
                .or(envelope.msg)
                .unwrap_or_else(|| format!("请求失败（HTTP {status}）"));
            let code = envelope
                .code
                .or_else(|| {
                    let prefix = message.split(':').next().unwrap_or_default().trim();
                    (prefix.starts_with("SMW_") && prefix.len() <= 80).then(|| prefix.to_string())
                })
                .unwrap_or_else(|| "SMW_BUSINESS_ERROR".into());
            return Err(SmwClientError {
                status: Some(status),
                code,
                message,
            });
        }
        envelope
            .extra
            .and_then(|value| value)
            .ok_or_else(|| SmwClientError {
                status: Some(status),
                code: "SMW_MISSING_EXTRA".into(),
                message: "成功响应缺少 extra".into(),
            })
    }
}

fn path_segment(value: &str) -> SmwClientResult<&str> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SmwClientError {
            status: None,
            code: "SMW_INVALID_ID".into(),
            message: "实例/任务 ID 必须是未经数值转换的十进制字符串".into(),
        });
    }
    Ok(value)
}

fn query(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

// `url` 已是 reqwest 的传递依赖；显式声明由 Cargo.toml 中的直接依赖补齐。
