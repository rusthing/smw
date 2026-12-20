//! 可信主体提供者装配。
//!
//! smw 只信任“网关已认证的用户 + 可信主体提供者算出的角色/组织集合”，
//! 具体实现见 [`adm`]：只读 ADM 库，把用户展开成 `user:/role:/org:` 令牌。
//! 定义里的动态主体表达式（[`org_leader`]）也复用同一个只读连接。
pub mod adm;
pub mod org_leader;
