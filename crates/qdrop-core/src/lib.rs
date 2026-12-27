//! QDrop 2.0 核心引擎库。
//!
//! 本 crate 保持纯 Rust 网络与 TLS 栈（无 OpenSSL 等系统 C 依赖），
//! 既供桌面端 `apps/desktop/src-tauri` 与命令行 `crates/qdrop-cli` 调用，
//! 也为未来编译为 HarmonyOS NEXT `.so`（NAPI）保留清晰边界。

pub mod devdrop;
pub mod discovery;
pub mod engine;
pub mod network;
pub mod sanitize;
pub mod server;
pub mod storage;
pub mod streaming_zip;
pub mod types;

pub use engine::{CoreEvent, QDropEngine};
pub use sanitize::{allocate_unique_timestamped_path, build_timestamped_filename};

use rust_embed::Embed;
use thiserror::Error;

/// 内嵌手机端 PWA 静态资源（由 `@qdrop/mobile-web` 构建输出至 `web-dist/`）。
#[derive(Embed)]
#[folder = "web-dist/"]
pub struct WebAssets;

/// QDrop 核心错误类型。
#[derive(Debug, Error)]
pub enum QDropError {
    #[error("资源未找到: {0}")]
    NotFound(String),
    #[error("鉴权失败: {0}")]
    Unauthorized(String),
    #[error("参数无效: {0}")]
    BadRequest(String),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("内部错误: {0}")]
    Internal(String),
}

/// 当前核心库版本号。
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 返回内嵌前端资源是否存在 `index.html`。
pub fn has_embedded_web_assets() -> bool {
    WebAssets::get("index.html").is_some()
}
