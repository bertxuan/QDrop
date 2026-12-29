//! 双窗口管理（主窗口 `main` + 边缘磁吸悬浮胶囊 `shelf`）。

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use qdrop_core::QDropEngine;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Position, Size};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const SHELF_WINDOW_LABEL: &str = "shelf";

/// 主窗口默认及最小逻辑尺寸（对齐 `tauri.conf.json`）。
pub const MAIN_DEFAULT_WIDTH: f64 = 680.0;
pub const MAIN_DEFAULT_HEIGHT: f64 = 800.0;
pub const MAIN_MIN_WIDTH: f64 = 480.0;
pub const MAIN_MIN_HEIGHT: f64 = 620.0;

/// 收起态悬浮胶囊窗口逻辑尺寸（相对 44×60 按钮在左侧留出 64px、上下各留出 42px 安全边距，确保光晕渐变消散、未读角标与悬停微凸不被裁切）。
pub const SHELF_COLLAPSED_WIDTH: f64 = 108.0;
pub const SHELF_COLLAPSED_HEIGHT: f64 = 144.0;

/// 展开态悬浮胶囊窗口逻辑尺寸（对齐 `DropShelf.tsx` max-w-324 / max-h-424 + p-2）。
pub const SHELF_EXPANDED_WIDTH: f64 = 340.0;
pub const SHELF_EXPANDED_HEIGHT: f64 = 440.0;

/// 展开态贴边安全边距（逻辑像素）。
pub const SHELF_EXPANDED_MARGIN: f64 = 12.0;

/// 灵动岛态悬浮胶囊窗口逻辑尺寸（水平悬浮胶囊，留出青蓝流光外环与弥散阴影安全边距）。
pub const SHELF_ISLAND_WIDTH: f64 = 308.0;
pub const SHELF_ISLAND_HEIGHT: f64 = 86.0;

/// 灵动岛态贴边安全边距（逻辑像素）。
pub const SHELF_ISLAND_MARGIN: f64 = 12.0;

/// 悬浮胶囊模式枚举编码（0=collapsed, 1=island, 2=expanded）。
const SHELF_MODE_COLLAPSED: u8 = 0;
const SHELF_MODE_ISLAND: u8 = 1;
const SHELF_MODE_EXPANDED: u8 = 2;

/// 全局退出标记：为 true 时允许 `main` 窗口真正关闭，否则拦截缩入系统托盘。
static EXITING: AtomicBool = AtomicBool::new(false);

/// 记录当前灵动岛是否由原本隐藏态触发的临时探出（temporary_peek）。
static SHELF_TEMP_PEEK: AtomicBool = AtomicBool::new(false);

/// 当前悬浮胶囊激活模式（0=collapsed, 1=island, 2=expanded）。
static SHELF_ACTIVE_MODE: AtomicU8 = AtomicU8::new(SHELF_MODE_COLLAPSED);

pub fn mark_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

pub fn is_exiting() -> bool {
    EXITING.load(Ordering::SeqCst)
}

/// 在 Windows 11 上为 `main` 窗口启用 DWM 原生硬件圆角与抗锯齿投影（Win10 或其他平台静默忽略）。
pub fn apply_main_window_corners(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            if let Ok(hwnd) = window.hwnd() {
                const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
                const DWMWCP_ROUND: i32 = 2;

                #[link(name = "dwmapi")]
                extern "system" {
                    fn DwmSetWindowAttribute(
                        hwnd: isize,
                        dw_attribute: u32,
                        pv_attribute: *const core::ffi::c_void,
                        cb_attribute: u32,
                    ) -> i32;
                }

                let preference: i32 = DWMWCP_ROUND;
                let _ = unsafe {
                    DwmSetWindowAttribute(
                        hwnd.0 as isize,
                        DWMWA_WINDOW_CORNER_PREFERENCE,
                        (&preference as *const i32).cast::<core::ffi::c_void>(),
                        std::mem::size_of::<i32>() as u32,
                    )
                };
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// 按主显示器逻辑工作区尺寸为 `main` 窗口做小屏安全边界适配并居中。
/// 大屏保持 `680×800` 默认尺寸，小屏笔记本按 `work_w - 64`、`work_h - 48` 收缩且不低于最小尺寸。
pub fn fit_main_window_to_work_area(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten());

    if let Some(m) = monitor {
        let scale = m.scale_factor();
        if scale > 0.0 {
            let area = m.work_area();
            let work_w = area.size.width as f64 / scale;
            let work_h = area.size.height as f64 / scale;
            let target_w = (work_w - 64.0).clamp(MAIN_MIN_WIDTH, MAIN_DEFAULT_WIDTH);
            let target_h = (work_h - 48.0).clamp(MAIN_MIN_HEIGHT, MAIN_DEFAULT_HEIGHT);
            if (target_w - MAIN_DEFAULT_WIDTH).abs() > 0.5
                || (target_h - MAIN_DEFAULT_HEIGHT).abs() > 0.5
            {
                let _ = window.set_size(Size::Logical(LogicalSize::new(target_w, target_h)));
            }
        }
    }
    let _ = window.center();
}

/// 显示并聚焦主窗口。
pub fn show_main_window(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到主窗口".to_string())?;
    let _ = window.unminimize();
    window
        .show()
        .map_err(|e| format!("显示主窗口失败: {}", e))?;

    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        const SW_SHOW: i32 = 5;
        const HWND_TOPMOST: isize = -1;
        const HWND_NOTOPMOST: isize = -2;
        const SWP_NOSIZE: u32 = 0x0001;
        const SWP_NOMOVE: u32 = 0x0002;
        const SWP_SHOWWINDOW: u32 = 0x0040;
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
        let raw_hwnd = hwnd.0 as isize;
        unsafe {
            ShowWindow(raw_hwnd, SW_SHOW);
            SetWindowPos(raw_hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
            SetWindowPos(raw_hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
            SetForegroundWindow(raw_hwnd);
        }
    }

    window
        .set_focus()
        .map_err(|e| format!("聚焦主窗口失败: {}", e))?;
    Ok(())
}

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn ShowWindow(hwnd: isize, n_cmd_show: i32) -> i32;
    fn SetForegroundWindow(hwnd: isize) -> i32;
    fn SetWindowPos(
        hwnd: isize,
        hwnd_insert_after: isize,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        u_flags: u32,
    ) -> i32;
}

/// 在不抢占键盘焦点的前提下显示 `shelf` 窗口（Windows 使用 `SW_SHOWNOACTIVATE`）。
fn show_shelf_no_activate(shelf: &tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(hwnd) = shelf.hwnd() {
            const SW_SHOWNOACTIVATE: i32 = 4;
            const HWND_TOPMOST: isize = -1;
            const SWP_NOSIZE: u32 = 0x0001;
            const SWP_NOMOVE: u32 = 0x0002;
            const SWP_NOACTIVATE: u32 = 0x0010;
            const SWP_SHOWWINDOW: u32 = 0x0040;

            unsafe {
                ShowWindow(hwnd.0 as isize, SW_SHOWNOACTIVATE);
                SetWindowPos(
                    hwnd.0 as isize,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
            return Ok(());
        }
    }

    let _ = shelf.set_always_on_top(true);
    shelf
        .show()
        .map_err(|e| format!("显示悬浮胶囊失败: {}", e))?;
    Ok(())
}

/// 按指定逻辑尺寸与贴边安全边距定位 `shelf` 窗口（垂直居中）。
/// Windows 下计算物理像素后用单次 `SetWindowPos` 原子更新位置与尺寸，消除右侧展开 1 帧闪烁。
fn position_shelf_window_rect(
    app: &AppHandle,
    target_w: f64,
    target_h: f64,
    margin: f64,
    dock_left: bool,
) -> Result<(), String> {
    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;

    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| shelf.current_monitor().ok().flatten());

    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let area = m.work_area();

        #[cfg(target_os = "windows")]
        if scale > 0.0 {
            if let Ok(hwnd) = shelf.hwnd() {
                const HWND_TOPMOST: isize = -1;
                const SWP_NOZORDER: u32 = 0x0004;
                const SWP_NOACTIVATE: u32 = 0x0010;

                let phys_w = (target_w * scale).round() as i32;
                let phys_h = (target_h * scale).round() as i32;
                let phys_margin = (margin * scale).round() as i32;
                let phys_x = if dock_left {
                    area.position.x + phys_margin
                } else {
                    area.position.x + area.size.width as i32 - phys_w - phys_margin
                };
                let phys_y = area.position.y + (area.size.height as i32 - phys_h) / 2;

                let ok = unsafe {
                    SetWindowPos(
                        hwnd.0 as isize,
                        HWND_TOPMOST,
                        phys_x,
                        phys_y,
                        phys_w,
                        phys_h,
                        SWP_NOACTIVATE | SWP_NOZORDER,
                    )
                };
                if ok != 0 {
                    return Ok(());
                }
            }
        }

        shelf
            .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
            .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;

        let area_x = area.position.x as f64 / scale;
        let area_y = area.position.y as f64 / scale;
        let area_w = area.size.width as f64 / scale;
        let area_h = area.size.height as f64 / scale;

        let x = if dock_left {
            area_x + margin
        } else {
            area_x + area_w - target_w - margin
        };
        let y = area_y + (area_h - target_h) / 2.0;

        shelf
            .set_position(Position::Logical(LogicalPosition::new(x, y)))
            .map_err(|e| format!("定位悬浮胶囊失败: {}", e))?;
        return Ok(());
    }

    shelf
        .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
        .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;

    Ok(())
}

/// 按当前激活模式重定位悬浮胶囊（切换停靠边时保留正在展示的灵动岛/展开态尺寸，避免裁切）。
pub fn reposition_shelf_for_edge(app: &AppHandle, dock_left: bool) -> Result<(), String> {
    let (target_w, target_h, margin) = match SHELF_ACTIVE_MODE.load(Ordering::SeqCst) {
        SHELF_MODE_ISLAND => (SHELF_ISLAND_WIDTH, SHELF_ISLAND_HEIGHT, SHELF_ISLAND_MARGIN),
        SHELF_MODE_EXPANDED => (
            SHELF_EXPANDED_WIDTH,
            SHELF_EXPANDED_HEIGHT,
            SHELF_EXPANDED_MARGIN,
        ),
        _ => (SHELF_COLLAPSED_WIDTH, SHELF_COLLAPSED_HEIGHT, 0.0),
    };
    position_shelf_window_rect(app, target_w, target_h, margin, dock_left)
}

/// 根据主显示器工作区尺寸计算并应用 `shelf` 窗口的位置与大小（贴右/左边缘垂直居中）。
pub fn position_shelf_window(
    app: &AppHandle,
    expanded: bool,
    dock_left: bool,
) -> Result<(), String> {
    let (target_w, target_h, margin) = if expanded {
        (
            SHELF_EXPANDED_WIDTH,
            SHELF_EXPANDED_HEIGHT,
            SHELF_EXPANDED_MARGIN,
        )
    } else {
        (SHELF_COLLAPSED_WIDTH, SHELF_COLLAPSED_HEIGHT, 0.0)
    };

    position_shelf_window_rect(app, target_w, target_h, margin, dock_left)
}

/// 切换悬浮胶囊可见性，返回切换后的可见状态。
pub fn toggle_shelf(app: &AppHandle, engine: &QDropEngine) -> Result<bool, String> {
    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;

    let currently_visible = shelf
        .is_visible()
        .unwrap_or_else(|_| engine.shelf_state().visible);
    let was_temp_peek = SHELF_TEMP_PEEK.swap(false, Ordering::SeqCst);
    let active_mode = SHELF_ACTIVE_MODE.load(Ordering::SeqCst);

    if currently_visible {
        // 若悬浮舱原本处于隐藏态、仅因收到文件触发灵动岛临时探出，按热键将其转为正常展开常显，而非直接隐藏
        if was_temp_peek && active_mode == SHELF_MODE_ISLAND {
            set_shelf_mode(app, engine, "expanded", false)?;
            return Ok(true);
        }
        shelf
            .hide()
            .map_err(|e| format!("隐藏悬浮胶囊失败: {}", e))?;
        SHELF_ACTIVE_MODE.store(SHELF_MODE_COLLAPSED, Ordering::SeqCst);
        engine.set_shelf_state(false, false);
        Ok(false)
    } else {
        let dock_left = engine.settings().shelf_edge == "left";
        SHELF_ACTIVE_MODE.store(SHELF_MODE_COLLAPSED, Ordering::SeqCst);
        position_shelf_window(app, false, dock_left)?;
        let _ = shelf.set_always_on_top(true);
        shelf
            .show()
            .map_err(|e| format!("显示悬浮胶囊失败: {}", e))?;
        engine.set_shelf_state(true, false);
        Ok(true)
    }
}

/// 调整悬浮胶囊展开态与窗口几何尺寸。
pub fn set_shelf_expanded(
    app: &AppHandle,
    engine: &QDropEngine,
    expanded: bool,
) -> Result<(), String> {
    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;

    SHELF_TEMP_PEEK.store(false, Ordering::SeqCst);
    SHELF_ACTIVE_MODE.store(
        if expanded {
            SHELF_MODE_EXPANDED
        } else {
            SHELF_MODE_COLLAPSED
        },
        Ordering::SeqCst,
    );

    let visible = shelf
        .is_visible()
        .unwrap_or_else(|_| engine.shelf_state().visible);

    let dock_left = engine.settings().shelf_edge == "left";
    position_shelf_window(app, expanded, dock_left)?;
    engine.set_shelf_state(visible, expanded);
    Ok(())
}

/// 切换悬浮胶囊三态（`"collapsed"` | `"island"` | `"expanded"`）。
/// - `"island"`：贴边显示 `308×86` 水平灵动岛，Windows 下使用 `SW_SHOWNOACTIVATE` 绝不抢占焦点；
/// - `"collapsed"`：若为临时 peek 且原本隐藏则优雅隐藏，否则缩回 `108×144` 贴边胶囊；
/// - `"expanded"`：清除临时 peek 标记，调整为 `340×440` 完整投递卡片并显示。
pub fn set_shelf_mode(
    app: &AppHandle,
    engine: &QDropEngine,
    mode: &str,
    temporary_peek: bool,
) -> Result<(), String> {
    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;

    let dock_left = engine.settings().shelf_edge == "left";

    match mode {
        "island" => {
            // 临时探出故意不改写 engine.shelf_state().visible，以便倒计时结束能退回隐藏态；
            // 期间若用户按 Alt+Shift+Q，toggle_shelf 会依据 SHELF_TEMP_PEEK + SHELF_MODE_ISLAND 转为展开常显。
            let was_hidden = !engine.shelf_state().visible;
            let is_temp = temporary_peek || was_hidden;
            SHELF_TEMP_PEEK.store(is_temp, Ordering::SeqCst);
            SHELF_ACTIVE_MODE.store(SHELF_MODE_ISLAND, Ordering::SeqCst);

            position_shelf_window_rect(
                app,
                SHELF_ISLAND_WIDTH,
                SHELF_ISLAND_HEIGHT,
                SHELF_ISLAND_MARGIN,
                dock_left,
            )?;
            show_shelf_no_activate(&shelf)?;
            Ok(())
        }
        "collapsed" => {
            let is_temp = SHELF_TEMP_PEEK.swap(false, Ordering::SeqCst);
            SHELF_ACTIVE_MODE.store(SHELF_MODE_COLLAPSED, Ordering::SeqCst);
            if (temporary_peek || is_temp) && !engine.shelf_state().visible {
                shelf
                    .hide()
                    .map_err(|e| format!("隐藏悬浮胶囊失败: {}", e))?;
                engine.set_shelf_state(false, false);
            } else {
                position_shelf_window_rect(
                    app,
                    SHELF_COLLAPSED_WIDTH,
                    SHELF_COLLAPSED_HEIGHT,
                    0.0,
                    dock_left,
                )?;
                engine.set_shelf_state(true, false);
            }
            Ok(())
        }
        "expanded" => {
            SHELF_TEMP_PEEK.store(false, Ordering::SeqCst);
            SHELF_ACTIVE_MODE.store(SHELF_MODE_EXPANDED, Ordering::SeqCst);
            position_shelf_window_rect(
                app,
                SHELF_EXPANDED_WIDTH,
                SHELF_EXPANDED_HEIGHT,
                SHELF_EXPANDED_MARGIN,
                dock_left,
            )?;
            let _ = shelf.set_always_on_top(true);
            shelf
                .show()
                .map_err(|e| format!("显示悬浮胶囊失败: {}", e))?;
            engine.set_shelf_state(true, true);
            Ok(())
        }
        other => Err(format!("不支持的悬浮胶囊模式: {}", other)),
    }
}

/// 优雅退出整个应用并关闭核心引擎。
pub fn quit_app(app: &AppHandle, engine: &QDropEngine) {
    mark_exiting();
    engine.shutdown();
    app.exit(0);
}
