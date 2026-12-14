//! SMW 对外 API 契约。
//!
//! `dto`、`vo` 与字典同时供服务端和 API client 使用；SeaORM 实体只在
//! `server` feature 下暴露，避免把数据库驱动带入轻量客户端。

pub const SMW_API_PREFIX: &str = "/smw";

pub mod dic;
pub mod dto;
pub mod vo;

#[cfg(feature = "server")]
pub mod mo;
