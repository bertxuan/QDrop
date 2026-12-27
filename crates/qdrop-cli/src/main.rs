//! QDrop 2.0 命令行入口。
//!
//! 支持：
//! - `qdrop send <paths...>`：把本地文件加入房间并展示终端二维码
//! - `qdrop clip [text]`：发送文本/剪贴板（无参数时从 stdin 读取）
//! - `qdrop serve`：启动常驻统一投送房间

use std::io::Read;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use qdrop_core::types::{AccessMode, AddTextRequest, WsServerEvent};
use qdrop_core::{CoreEvent, QDropEngine, CORE_VERSION};
use qrcode::render::unicode;
use qrcode::QrCode;

#[derive(Debug, Parser)]
#[command(name = "qdrop", version = CORE_VERSION, about = "QDrop 局域网极速快传 CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// 将本地文件或目录推送到临时房间并显示扫码二维码
    Send {
        /// 要分享的文件或目录路径（可传多个）
        #[arg(required = true)]
        paths: Vec<PathBuf>,
        /// 指定监听端口（默认 8080，冲突自动递增）
        #[arg(long, default_value_t = 8080)]
        port: u16,
        /// 指定绑定网卡名称或 IP
        #[arg(long)]
        ip: Option<String>,
        /// 启用 4-6 位 PIN 码保护
        #[arg(long)]
        pin: Option<String>,
        /// 单次下载后自毁
        #[arg(long)]
        single_use: bool,
        /// 条目过期秒数
        #[arg(long)]
        ttl: Option<u64>,
    },
    /// 将文本或标准输入作为消息发布到房间
    Clip {
        /// 要分享的文本（省略则从 stdin 读取）
        text: Option<String>,
        /// 指定监听端口
        #[arg(long, default_value_t = 8080)]
        port: u16,
        /// 指定绑定网卡名称或 IP
        #[arg(long)]
        ip: Option<String>,
        /// 启用 PIN 码保护
        #[arg(long)]
        pin: Option<String>,
    },
    /// 启动常驻 QDrop 统一投送房间服务
    Serve {
        /// 指定监听端口
        #[arg(long, default_value_t = 8080)]
        port: u16,
        /// 指定绑定网卡名称或 IP
        #[arg(long)]
        ip: Option<String>,
        /// 启用 PIN 码保护
        #[arg(long)]
        pin: Option<String>,
        /// 关闭 URL Token 鉴权（允许局域网免密直连）
        #[arg(long)]
        no_token: bool,
        /// 设为只读模式（仅允许浏览与下载）
        #[arg(long)]
        read_only: bool,
    },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let engine = QDropEngine::new_ephemeral(None)?;

    match cli.command {
        Commands::Send {
            paths,
            port,
            ip,
            pin,
            single_use,
            ttl,
        } => {
            configure_engine(&engine, port, ip, pin, false, false)?;
            let added = engine.add_local_files(paths, Some(single_use), ttl)?;
            if added.is_empty() {
                eprintln!("未找到任何有效文件。");
                std::process::exit(1);
            }
            let snap = engine.start_server().await?;
            println!("已加入 {} 个文件：", added.len());
            for item in &added {
                println!("  • {}", item.title);
            }
            print_banner(&snap.qr_url, &snap.server_url, snap.security.pin.as_deref());
            run_until_ctrl_c(engine).await;
        }
        Commands::Clip {
            text,
            port,
            ip,
            pin,
        } => {
            let content = match text {
                Some(t) => t,
                None => {
                    let mut buf = String::new();
                    std::io::stdin().read_to_string(&mut buf)?;
                    buf
                }
            };
            if content.trim().is_empty() {
                eprintln!("文本内容为空，已取消。");
                std::process::exit(1);
            }
            configure_engine(&engine, port, ip, pin, false, false)?;
            let item = engine.add_text_item(
                AddTextRequest {
                    content,
                    mime_type: None,
                    device_name: None,
                    title: None,
                    ttl_secs: None,
                },
                true,
                "cli".to_string(),
            )?;
            let snap = engine.start_server().await?;
            println!("已发布文本条目：{}", item.title);
            print_banner(&snap.qr_url, &snap.server_url, snap.security.pin.as_deref());
            run_until_ctrl_c(engine).await;
        }
        Commands::Serve {
            port,
            ip,
            pin,
            no_token,
            read_only,
        } => {
            configure_engine(&engine, port, ip, pin, no_token, read_only)?;
            let snap = engine.start_server().await?;
            print_banner(&snap.qr_url, &snap.server_url, snap.security.pin.as_deref());
            run_until_ctrl_c(engine).await;
        }
    }

    Ok(())
}

fn configure_engine(
    engine: &QDropEngine,
    port: u16,
    ip: Option<String>,
    pin: Option<String>,
    no_token: bool,
    read_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut settings = engine.settings();
    settings.preferred_port = port;
    engine.update_settings(settings)?;

    if let Some(target) = ip {
        engine.switch_network(&target)?;
    }

    let mut sec = engine.security_config();
    if no_token {
        sec.token_enabled = false;
    }
    if read_only {
        sec.access_mode = AccessMode::ReadOnly;
    }
    if let Some(p) = pin {
        let trimmed = p.trim();
        if trimmed.is_empty()
            || trimmed.len() < 4
            || trimmed.len() > 8
            || !trimmed.chars().all(|c| c.is_ascii_digit())
        {
            return Err("PIN 码格式无效：请输入 4-8 位纯数字".into());
        }
        sec.require_pin = true;
        sec.pin = Some(trimmed.to_string());
    }
    engine.update_security(sec);
    Ok(())
}

fn print_banner(qr_url: &str, server_url: &str, pin: Option<&str>) {
    println!("\n================ QDrop ================");
    println!("服务地址: {}", server_url);
    println!("扫码链接: {}", qr_url);
    if let Some(p) = pin {
        println!("访问 PIN: {}", p);
    }
    match QrCode::new(qr_url.as_bytes()) {
        Ok(code) => {
            let rendered = code
                .render::<unicode::Dense1x2>()
                .dark_color(unicode::Dense1x2::Light)
                .light_color(unicode::Dense1x2::Dark)
                .build();
            println!("\n{}\n", rendered);
        }
        Err(err) => {
            eprintln!("二维码生成失败: {}", err);
        }
    }
    println!("按 Ctrl+C 停止服务...\n");
}

async fn run_until_ctrl_c(engine: QDropEngine) {
    let mut rx = engine.subscribe_events();
    let log_task = tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            if let CoreEvent::WsEvent(ws) = ev {
                match ws {
                    WsServerEvent::ItemAdded(item) => {
                        println!("[+] 新条目: {} ({})", item.title, item.sender_device);
                    }
                    WsServerEvent::ItemRemoved(rm) => {
                        println!("[-] 移除条目: {} (原因: {})", rm.id, rm.reason);
                    }
                    WsServerEvent::ClientsUpdated(clients) => {
                        println!("[*] 在线客户端数: {}", clients.len());
                    }
                    WsServerEvent::CollabUpdated(doc) => {
                        println!(
                            "[~] 协作文档更新 v{} ({})",
                            doc.version, doc.updated_by_device
                        );
                    }
                    _ => {}
                }
            }
        }
    });

    let _ = tokio::signal::ctrl_c().await;
    println!("\n正在优雅停止 QDrop 服务...");
    log_task.abort();
    engine.shutdown();
}
