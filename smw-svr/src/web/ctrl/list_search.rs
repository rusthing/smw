//! `SearchParams` → 运行时 `ListSearch` 的唯一翻译点。
//!
//! 各 `search/page` 端点都从这里取参数，避免每个 ctrl 各写一遍排序解析：
//! 框架的 `SearchParams::sorts()` 没对外开放，排序只能从 `_orderBy`
//! （`字段:asc,字段:desc`）自己还原。

use std::collections::HashMap;

use robotech::dao::{SearchParams, build_search_condition};
use sea_orm::ColumnTrait;
use smw_runtime::query::ListSearch;

/// 把扁平查询参数翻成运行时可用的分页 / 筛选 / 排序。
///
/// `like` 是 `_keyword` 参与模糊匹配的列；列名走 snake_case，与实体列同名。
pub fn list_search<C: ColumnTrait>(query: &HashMap<String, String>, like: &[C]) -> ListSearch {
    let params = SearchParams::from_query(query);
    let flat = params.to_query_map();
    let sorts = flat
        .get("_orderBy")
        .or_else(|| flat.get("_order_by"))
        .map(|expr| parse_sorts(expr))
        .unwrap_or_default();
    ListSearch {
        condition: build_search_condition(&params, like),
        sorts,
        page: params.page().value(),
        size: params.size().value(),
    }
}

/// 解析 `_orderBy`：`字段:asc` 升序、`字段:desc` 降序、裸字段名按升序。
fn parse_sorts(expr: &str) -> Vec<(String, bool)> {
    expr.split(',')
        .filter_map(|item| {
            let item = item.trim();
            if item.is_empty() {
                return None;
            }
            if let Some(field) = item.strip_suffix(":desc") {
                Some((field.trim().to_owned(), false))
            } else if let Some(field) = item.strip_suffix(":asc") {
                Some((field.trim().to_owned(), true))
            } else {
                Some((item.to_owned(), true))
            }
        })
        .collect()
}
