//! # 表单附件（file）
//!
//! 请假条、报销单这类单据常带附件（病假条、发票照片）。附件本体不入业务库，
//! 统一交给 `oss-rs` 存：smw 只保存对象引用，表单里落的是引用数组。
//!
//! 分工与取舍：
//! - **上传走 smw**：前端把文件交给 smw，smw 校验大小后转给 oss。这样附件大小、
//!   类型与「谁上传的」三件事在同一条请求里就能卡住，不需要前端另建一条 OSS 通道。
//! - **下载走 smw**：返回一律 `attachment`（不 inline），扩展名不参与响应类型判断。
//!   单据附件可能是别人上传的 PDF/图片，inline 会让「预览」变成同域渲染入口。
//! - **对象 ID 即凭据**：对象 ID 是雪花号，不可枚举；能拿到 ID 的都是从单据详情里
//!   读到它的参与者。这是 OSS 侧既有的口径（登录即可下载），smw 不额外造一套授权。

use anyhow::anyhow;
use arc_swap::ArcSwapOption;
use config::Value;
use robotech::api_client::ApiClientConfig;
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use std::sync::Arc;

use crate::config::FileConfig;

/// 附件配置。未登记表示没配 `[api.oss]`，附件接口直接返回 `SMW_FILE_DISABLED`。
static FILE_CONFIG: ArcSwapOption<FileConfig> = ArcSwapOption::const_empty();

/// 附件引用。表单里以这个结构落库，前端按 `obj_id` 走下载接口。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, utoipa::ToSchema)]
pub struct FileRefVo {
    /// 对象 ID：下载接口的路径参数
    pub obj_id: String,
    /// 引用 ID：OSS 侧「本次上传」的记录，删引用用
    pub ref_id: String,
    /// 原始文件名，仅用于展示与下载时的默认名
    pub name: String,
    /// 字节数
    pub size: u64,
}

/// # 初始化 OSS 客户端
///
/// 只有配置了 `[api.oss]` 才初始化：附件是可选能力，多数部署不开也该能起服务。
pub async fn setup(
    api: &HashMap<String, ApiClientConfig>,
    changed: &Option<HashMap<String, Value>>,
    config: &FileConfig,
) -> anyhow::Result<()> {
    if !api.contains_key("oss") {
        return Ok(());
    }
    oss_api_client::setup_oss_api_client(api.clone(), changed)
        .await
        .map_err(|error| anyhow!("初始化 OSS 客户端失败：{error}"))?;
    FILE_CONFIG.store(Some(Arc::new(config.clone())));
    Ok(())
}

/// 当前附件配置；`None` 表示附件能力未启用。
pub fn current() -> Option<Arc<FileConfig>> {
    FILE_CONFIG.load_full()
}

/// 校验并上传一个附件，返回可落进表单的引用。
///
/// ## 参数
/// * `config` - 附件配置（bucket 与大小上限）
/// * `file_name` - 客户端声明的文件名，只保留文件名部分
/// * `bytes` - 文件内容
/// * `user_id` - 上传人，记到 OSS 侧作为归属
pub async fn upload(
    config: &FileConfig,
    file_name: &str,
    bytes: Vec<u8>,
    user_id: u64,
) -> anyhow::Result<FileRefVo> {
    let name = sanitize_file_name(file_name);
    let size = bytes.len() as u64;
    if size == 0 {
        return Err(anyhow!("附件为空：{name}"));
    }
    if size > config.max_bytes {
        return Err(anyhow!(
            "附件超过上限：{name} 为 {size} 字节（上限 {}）",
            config.max_bytes
        ));
    }
    let client = oss_api_client::get_oss_api_client()
        .map_err(|error| anyhow!("附件服务未就绪: {error}"))?;
    let ro = client
        .file
        .upload_file_content(&config.bucket, &name, bytes, user_id)
        .await
        .map_err(|error| anyhow!("上传附件 {name} 失败: {error}"))?;
    if !ro.is_ok() {
        return Err(anyhow!("上传附件 {name} 失败: {}（code={:?}）", ro.msg, ro.code));
    }
    let extra = ro
        .extra
        .ok_or_else(|| anyhow!("附件 {name} 上传成功但没有返回文件引用"))?;
    let obj_id = json_u64(extra.get("objId").or_else(|| extra.get("obj_id")))?;
    let ref_id = json_u64(extra.get("id"))?;
    Ok(FileRefVo {
        obj_id: obj_id.to_string(),
        ref_id: ref_id.to_string(),
        name,
        size,
    })
}

/// 按对象引用 ID 下载附件内容。
///
/// oss-rs 的下载接口吃的是**引用** id（`oss_obj_ref`）而不是对象 id：
/// 同一份内容被多次引用时，对象与引用是一对多，下载必须走引用。
pub async fn download(ref_id: u64, user_id: u64) -> anyhow::Result<Vec<u8>> {
    let client = oss_api_client::get_oss_api_client()
        .map_err(|error| anyhow!("附件服务未就绪: {error}"))?;
    client
        .file
        .download_file(ref_id, user_id)
        .await
        .map_err(|error| anyhow!("下载附件 {ref_id} 失败: {error}"))
}

/// 只保留文件名部分，去掉路径分隔符与控制字符。
///
/// 客户端传上来的 `file_name` 不可信：带 `../` 会污染 OSS 侧的对象名，
/// 带换行会破坏下载响应头。这里统一收敛成「最后一段」并替换危险字符。
pub fn sanitize_file_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim()
        .trim_matches('"');
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_control() { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return "unnamed".to_string();
    }
    // 过长的文件名在部分文件系统上会被截断，保留扩展名的前提下截到 120 字符
    if cleaned.chars().count() > 120 {
        let suffix: String = cleaned
            .chars()
            .rev()
            .take(20)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let head: String = cleaned.chars().take(100).collect();
        return format!("{head}{suffix}");
    }
    cleaned
}

/// OSS 返回的 ID 可能是字符串（框架把 u64 序列化成字符串）也可能是数字。
fn json_u64(value: Option<&JsonValue>) -> anyhow::Result<u64> {
    let value = value.ok_or_else(|| anyhow!("附件引用缺少 ID 字段"))?;
    if let Some(number) = value.as_u64() {
        return Ok(number);
    }
    value
        .as_str()
        .and_then(|text| text.parse::<u64>().ok())
        .ok_or_else(|| anyhow!("附件引用 ID 不是合法数字: {value}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_name_drops_path_and_control_chars() {
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name(r"C:\temp\病假条.pdf"), "病假条.pdf");
        assert_eq!(sanitize_file_name("a\nb.txt"), "a_b.txt");
        assert_eq!(sanitize_file_name("   "), "unnamed");
        assert_eq!(sanitize_file_name(".."), "unnamed");
    }

    #[test]
    fn long_file_name_keeps_extension() {
        let long = format!("{}.pdf", "文".repeat(200));
        let name = sanitize_file_name(&long);
        assert!(name.chars().count() <= 120, "{name}");
        assert!(name.ends_with(".pdf"), "{name}");
    }

    #[test]
    fn parses_id_from_string_or_number() {
        assert_eq!(json_u64(Some(&JsonValue::from(42))).unwrap(), 42);
        assert_eq!(
            json_u64(Some(&JsonValue::from("4251962502585946112"))).unwrap(),
            4251962502585946112
        );
        assert!(json_u64(None).is_err());
    }

    #[test]
    fn empty_file_is_rejected_before_upload() {
        let config = FileConfig {
            bucket: "smw".to_string(),
            max_bytes: 1024,
        };
        // 走不到 OSS 客户端就会先被空文件与大小上限拦下
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert!(runtime
            .block_on(upload(&config, "a.txt", Vec::new(), 1))
            .is_err());
        assert!(runtime
            .block_on(upload(&config, "a.txt", vec![0u8; 2048], 1))
            .is_err());
    }
}
