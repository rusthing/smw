mod definition_router;

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};

    type Route = (String, String);

    fn data_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../data")
    }

    fn read_jsonl(name: &str) -> Vec<Value> {
        let path = data_dir().join(name);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("读取 {} 失败：{error}", path.display()));
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .enumerate()
            .map(|(index, line)| {
                serde_json::from_str(line).unwrap_or_else(|error| {
                    panic!(
                        "{} 第 {} 行不是合法 JSON：{error}",
                        path.display(),
                        index + 1
                    )
                })
            })
            .collect()
    }

    fn text<'a>(row: &'a Value, field: &str) -> &'a str {
        row[field]
            .as_str()
            .unwrap_or_else(|| panic!("缺少字符串字段 {field}：{row}"))
    }

    /// 与 perm-sync 的 route_shape 保持一致：参数名不同不构成两条路由。
    fn shape(path: &str) -> String {
        path.split('/')
            .map(|segment| {
                if segment.starts_with('{') && segment.ends_with('}') {
                    "{}"
                } else {
                    segment
                }
            })
            .collect::<Vec<_>>()
            .join("/")
    }

    fn actual_routes() -> BTreeSet<Route> {
        robotech::web::collect_route_specs()
            .into_iter()
            // 契约面（`/{svc}/swagger-ui` 两条）属框架面：`route.jsonl` 里是 `authn`
            // 行、下面会被跳过，所以这里也只比业务路由。运行期路由表是进程级共享的，
            // 是否先被其它单测 `declare_swagger_routes` 声明不该改变本用例结论。
            .filter(|spec| !robotech::web::is_swagger_ui_route(spec.template))
            .map(|spec| (spec.method.to_ascii_uppercase(), shape(spec.template)))
            .collect()
    }

    /// 独立于 route.jsonl 的资源归属预期，防止把高危路由随手挂到普通查询权限。
    fn expected_assignment(method: &str, path: &str) -> (&'static str, &'static str) {
        let high_risk = [
            ("/cancel", "012003004"),
            ("/terminate", "012003004"),
            ("/suspend", "012003004"),
            ("/resume", "012003004"),
            ("/unstick", "012003004"),
            ("/retry-result", "012003010"),
        ];
        for (suffix, group) in high_risk {
            if path.ends_with(suffix) {
                return (group, "modify");
            }
        }
        if path.contains("/job/{}/retry") {
            return ("012003002", "modify");
        }
        if path.contains("/job/{}/skip") {
            return ("012003003", "modify");
        }
        if path.contains("/compensation/{}/pause") || path.contains("/compensation/{}/confirm") {
            return ("012003008", "modify");
        }
        if path.contains("/compensation/{}/skip") {
            return ("012003009", "modify");
        }
        if path.ends_with("/compensate") {
            return ("012003006", "modify");
        }
        if path.ends_with("/compensations") {
            return ("012003006", "query");
        }
        if path.ends_with("/migrate-version") {
            return ("012003005", "modify");
        }
        if path.ends_with("/migration/dry-run") {
            return ("012003005", "query");
        }
        // 管理员入口不进普通「人工任务」权限：改派与强制退回都是纠错动作，
        // 单独挂在 012002003，业务人员拿到办理权也点不到。
        if path.ends_with("/task/{}/reassign") || path.ends_with("/task/{}/admin-return") {
            return ("012002003", "modify");
        }
        if path.starts_with("/smw/authz/app/") {
            return (
                "012004002",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/authz/subprocess/") {
            return (
                "012004003",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/delegate/") {
            // 委托是个人自助面：查询看本人规则，保存/停用只能改本人相关规则。
            return (
                "012002004",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/command/") {
            return ("012002001", "query");
        }
        // 表单附件：发起人与审批人都要能传/看附件，挂人工任务权限段下的
        // 「表单附件」组，不和流程实例管理权限绑在一起。
        if path.starts_with("/smw/file/") {
            return (
                "012002005",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/audit/") {
            return ("012004001", "query"); // 工作流审计
        }
        if path.starts_with("/smw/inspection/") {
            return ("012003007", "query");
        }
        if path.starts_with("/smw/job/") {
            return (
                "012003001",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/definition/") {
            return match (method, path) {
                (_, "/smw/definition/publish" | "/smw/definition/draft") => ("012001001", "modify"),
                ("POST", path) if path.ends_with("/enabled") || path.ends_with("/delete") => {
                    ("012001001", "modify")
                }
                _ => ("012001001", "query"),
            };
        }
        if path.starts_with("/smw/endpoint/") {
            return (
                "012001002",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/inbox/") {
            // 跨应用收件箱与单应用待办同属“人工任务”权限，查询即读。
            return (
                "012002002",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        if path.starts_with("/smw/task/") || path.contains("/task/") {
            return (
                "012002002",
                if method == "GET" { "query" } else { "modify" },
            );
        }
        // 「我发起的」是个人自助视图，和待办同属人工任务权限：业务人员不一定有
        // 流程实例管理权限（012002001），但一定有看自己单子的诉求。
        if path.starts_with("/smw/instance/mine/") {
            return ("012002002", "query");
        }
        // 审批链是办理界面上的一部分：谁在办这单，就必须能看前面环节的意见，
        // 所以挂人工任务权限，而不是流程实例管理权限。
        if path.ends_with("/approval-chain") {
            return ("012002002", "query");
        }
        if path.starts_with("/smw/instance/") {
            return match (method, path) {
                ("POST", "/smw/instance/start") => ("012002001", "add"),
                // 撤回是发起人对本人单据的自助动作，和「我发起的」同一口径：
                // 挂人工任务权限，不能让业务人员为了撤自己的单子去要实例管控权限。
                ("POST", _) if path.ends_with("/withdraw") => ("012002002", "modify"),
                // 挂起/恢复/取消/终止/改派属于运维管控，留在实例管理权限段。
                ("POST", _) => ("012002001", "modify"),
                _ => ("012002001", "query"),
            };
        }
        panic!("路由 {method} {path} 未定义权限归属，请补充 expected_assignment");
    }

    #[test]
    fn every_registered_smw_route_has_exact_seed_and_permission_point() {
        let actual = actual_routes();
        assert!(!actual.is_empty(), "没有收集到 SMW 路由");
        assert!(
            actual.iter().all(|(_, path)| path.starts_with("/smw/")),
            "smw-svr 注册了非 /smw 业务路由，需单独核对权限：{actual:#?}"
        );

        let groups: BTreeMap<String, String> = read_jsonl("group.jsonl")
            .into_iter()
            .map(|row| (text(&row, "t").to_string(), text(&row, "n").to_string()))
            .collect();
        let permissions: BTreeSet<(String, String)> = read_jsonl("perm.jsonl")
            .into_iter()
            .map(|row| (text(&row, "s").to_string(), text(&row, "o").to_string()))
            .collect();
        let mut used_permissions = BTreeSet::new();
        let mut declared = BTreeSet::new();
        let mut declared_all = BTreeSet::new();

        for row in read_jsonl("route.jsonl") {
            let method = text(&row, "m").to_ascii_uppercase();
            let raw_path = text(&row, "p");
            let path = shape(raw_path);
            let route = (method.clone(), path.clone());
            assert!(
                declared_all.insert(route.clone()),
                "route.jsonl 存在重复路由：{route:?}"
            );
            // `a = "authn"` 是「登录即可访问、不挂功能权限」的声明（文档类接口），
            // 它进网关的路由表，但不进权限树：没有分组、没有权限点，也不参与
            // 「与真实业务路由一一对应」的比对——它本来就由 API 文档切片提供，
            // 不在 ROUTER_SLICE 里。`authz` 才是业务路由。
            match text(&row, "a") {
                "authn" => {
                    assert!(
                        path.starts_with("/smw/"),
                        "authn 声明只允许用于 /smw 下的登录即可访问接口：{route:?}"
                    );
                    continue;
                }
                "authz" => {}
                other => panic!("未知的鉴权类型 {other:?}：{route:?}"),
            }
            declared.insert(route.clone());

            let group = text(&row, "g");
            let operation = text(&row, "o");
            let (expected_group, expected_operation) = expected_assignment(&method, &path);
            assert_eq!(group, expected_group, "路由 {method} {path} 权限分组错误");
            assert_eq!(
                operation, expected_operation,
                "路由 {method} {path} 操作类型错误"
            );
            assert_eq!(group.len(), 9, "路由 {method} {path} 必须指向三级主体分组");
            let subject = groups
                .get(group)
                .unwrap_or_else(|| panic!("路由 {method} {path} 引用了不存在的分组 {group}"));
            assert!(
                permissions.contains(&(subject.clone(), operation.to_string())),
                "路由 {method} {path} 缺少权限点：({subject}, {operation})"
            );
            used_permissions.insert((subject.clone(), operation.to_string()));
        }

        let missing: Vec<_> = actual.difference(&declared).collect();
        let stale: Vec<_> = declared.difference(&actual).collect();
        assert!(
            missing.is_empty() && stale.is_empty(),
            "route.jsonl 与真实路由不一致\n代码有但未声明：{missing:#?}\n声明了但代码没有：{stale:#?}"
        );
        let unused: Vec<_> = permissions.difference(&used_permissions).collect();
        assert!(
            unused.is_empty(),
            "perm.jsonl 存在没有任何路由使用的权限点：{unused:#?}"
        );

        let apps = read_jsonl("app.jsonl");
        assert_eq!(apps.len(), 1, "SMW 只应有一个应用行");
        assert_eq!(text(&apps[0], "c"), "smw");
        assert_eq!(text(&apps[0], "g"), "012");
        assert_eq!(groups.get("012").map(String::as_str), Some("状态机工作流"));
        for code in groups.keys().filter(|code| code.len() > 3) {
            assert!(
                groups.contains_key(&code[..code.len() - 3]),
                "分组 {code} 的父级不存在"
            );
        }
    }

    #[test]
    fn whitelist_is_exact_and_only_references_declared_business_routes() {
        let declared: BTreeSet<Route> = read_jsonl("route.jsonl")
            .into_iter()
            .map(|row| (text(&row, "m").to_ascii_uppercase(), shape(text(&row, "p"))))
            .collect();
        for row in read_jsonl("whitelist.jsonl") {
            let method = text(&row, "m").to_ascii_uppercase();
            let path = text(&row, "p");
            assert!(
                !path.contains('{') && !path.contains('*'),
                "白名单必须是精确 URL：{path}"
            );
            assert!(
                [
                    "enum-options",
                    "app-directory",
                    "dashboard-read",
                    "log-read",
                    "health",
                    "login"
                ]
                .contains(&text(&row, "r")),
                "白名单理由码非法：{row}"
            );
            if path == "/actuator/health" {
                assert_eq!(
                    text(&row, "r"),
                    "health",
                    "框架健康检查必须使用 health 理由"
                );
                continue;
            }
            assert!(
                declared.contains(&(method.clone(), path.to_string())),
                "白名单指向未声明的业务路由：{method} {path}"
            );
        }
    }
}
