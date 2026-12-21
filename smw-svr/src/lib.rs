pub mod config;
pub mod error;
pub mod file;
pub mod nats_commands;
pub mod notify;
pub mod subject;
pub mod web;
pub mod worker;

pub use smw_api::*;
pub use smw_core as core;
pub use smw_runtime as runtime;

/// # 契约门禁：代码注册的路由 vs `data/route.jsonl` 声明
///
/// 判定与报错文案在框架里（`robotech::web::assert_route_declarations`），13 个
/// 服务共用一份实现。放在 `src/` 下的单元测试里：`ROUTE_SPEC_SLICE` 是
/// `distributed_slice` 静态，不随 rlib 链接进集成测试二进制，放 `tests/` 会
/// 让 `collect_route_specs()` 返回空集、门禁永远通过。
#[cfg(test)]
mod contract_gate {
    /// 路由路径前缀；与 `data/meta.jsonl` 里的 `svc`（登记归属）不是一回事
    const SERVICE: &str = "smw";

    #[test]
    fn 路由声明与代码注册双向相等() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../data/route.jsonl");
        let declared =
            std::fs::read_to_string(path).unwrap_or_else(|error| panic!("读取 {path}：{error}"));
        robotech::web::assert_route_declarations(SERVICE, &declared);
    }
}
