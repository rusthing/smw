//! 输出真实注册的业务路由，供 adm perm-sync 的 `--code-routes smw-svr:<file>` 对账。
//! 每行格式为 `METHOD /path`，不连接数据库、配置中心或 Redis。

// 保留 smw-svr 的链接单元，使 distributed_slice 中的路由注册项进入最终二进制。
use smw_svr as _;

fn main() {
    let mut routes = robotech::web::collect_route_specs()
        .into_iter()
        .map(|spec| (spec.method.to_ascii_uppercase(), spec.template.to_string()))
        .collect::<Vec<_>>();
    routes.sort();
    for (method, path) in routes {
        println!("{method} {path}");
    }
}
