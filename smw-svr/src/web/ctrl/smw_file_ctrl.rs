//! # 表单附件接口
//!
//! 两个动作：上传、下载。附件本体在 `oss-rs`，smw 只做大小校验与转发，
//! 表单里落的是 [`FileRefVo`] 数组。

use axum::Json;
use axum::body::Body;
use axum::extract::{Multipart, Path, Query};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use robotech::api::Ro;
use robotech::web::CtrlError;

use crate::error::http_error;
use crate::file;

/// 读取当前附件配置；`[api.oss]` 没配时给出稳定错误码而不是 500 堆栈。
fn file_config() -> Result<std::sync::Arc<crate::config::FileConfig>, CtrlError> {
    file::current().ok_or_else(|| {
        CtrlError::Runtime(anyhow::anyhow!(
            "SMW_FILE_DISABLED: 未配置 [api.oss]，表单附件不可用"
        ))
    })
}

/// # 上传表单附件
///
/// `multipart/form-data`，字段名固定 `file`。返回对象引用，前端把它放进表单
/// 的附件字段（`x-widget: upload` 的数组）。
#[utoipa::path(
    post,
    path = "/smw/file/upload",
    request_body(content = String, content_type = "multipart/form-data", description = "字段名 file"),
    responses((status = OK, body = Ro<serde_json::Value>))
)]
pub async fn upload_file(
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    let config = file_config()?;
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;

    let mut file_name = None;
    let mut bytes = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!("读取上传表单失败: {error}")))?
    {
        if field.name() == Some("file") {
            file_name = field.file_name().map(str::to_string);
            bytes = Some(
                field
                    .bytes()
                    .await
                    .map_err(|error| {
                        CtrlError::Runtime(anyhow::anyhow!("读取上传文件失败: {error}"))
                    })?
                    .to_vec(),
            );
        }
    }

    let bytes =
        bytes.ok_or_else(|| CtrlError::Runtime(anyhow::anyhow!("缺少 file 字段")))?;
    let file_name = file_name.unwrap_or_else(|| "unnamed".to_string());
    let file_ref = file::upload(&config, &file_name, bytes, actor.user_id)
        .await
        .map_err(|error| CtrlError::Runtime(error))?;
    Ok(Json(Ro::success("附件已上传".into()).extra(Some(
        serde_json::to_value(file_ref)
            .map_err(|error| CtrlError::Runtime(anyhow::anyhow!("序列化附件引用失败: {error}")))?,
    ))))
}

/// # 下载表单附件
///
/// 一律按 `attachment` 返回，不让浏览器按扩展名 inline 渲染——单据附件可能是
/// 别人上传的内容，inline 等于把「预览」变成同域执行入口。
#[utoipa::path(
    get,
    path = "/smw/file/{ref_id}",
    params(
        ("ref_id" = u64, Path, description = "上传时返回的 ref_id（对象引用 ID；oss-rs 按引用取对象）"),
        ("name" = Option<String>, Query, description = "下载时的文件名，仅用于响应头")
    ),
    responses((status = OK, body = Vec<u8>), (status = NOT_FOUND, body = Ro<serde_json::Value>))
)]
pub async fn download_file(
    headers: HeaderMap,
    Path(ref_id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Response, CtrlError> {
    if file::current().is_none() {
        return Err(CtrlError::Runtime(anyhow::anyhow!(
            "SMW_FILE_DISABLED: 未配置 [api.oss]，表单附件不可用"
        )));
    }
    let ref_id = ref_id
        .trim_end_matches(|c: char| !c.is_ascii_digit())
        .parse::<u64>()
        .map_err(|_| CtrlError::Runtime(anyhow::anyhow!("SMW_FILE_NOT_FOUND: 非法附件引用 ID")))?;
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let bytes = file::download(ref_id, actor.user_id)
        .await
        .map_err(|error| CtrlError::Runtime(error))?;

    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    // 文件名由调用方从单据里带过来；不可信，所以只保留末段并去掉引号与换行，
    // 响应头里出现裸换行等于响应拆分（response splitting）。
    let name = query
        .get("name")
        .map(|raw| file::sanitize_file_name(raw))
        .unwrap_or_else(|| format!("attachment-{ref_id}"));
    let disposition = format!("attachment; filename=\"{}\"", name.replace('"', "_"));
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition).unwrap_or_else(|_| HeaderValue::from_static("attachment")),
    );
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

