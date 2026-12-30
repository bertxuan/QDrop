//! 双窗口管理（主窗口 `main` + 边缘磁吸悬浮胶囊 `shelf`）。
//!
//! 跨平台边界：
//! - Windows 11：主窗口通过 DWM `DWMWA_WINDOW_CORNER_PREFERENCE` 启用原生圆角；悬浮窗通过物理像素
//!   单次 `SetWindowPos` 原子更新位置/尺寸并使用 `SW_SHOWNOACTIVATE` 防止抢占焦点。
//! - macOS：主窗口启用 `Titled | FullSizeContentView` 获取 WindowServer 原生圆角与投影并隐藏系统交通灯；
//!   悬浮窗启用 `CanJoinAllSpaces | FullScreenAuxiliary` 并关闭系统矩形阴影，灵动岛使用 `orderFrontRegardless`。

use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU8, Ordering};
use std::sync::Mutex;

use qdrop_core::types::ThemePreference;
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

/// 展开态悬浮胶囊窗口逻辑尺寸（内部卡片保持 324×424，四周各留出 22px 透明安全边距以完整容纳柔光投影不硬裁切）。
pub const SHELF_EXPANDED_WIDTH: f64 = 368.0;
pub const SHELF_EXPANDED_HEIGHT: f64 = 468.0;

/// 展开态贴边安全边距（透明留白已内置于窗口四周，此处归零保持卡片距屏边轻盈视觉距离）。
pub const SHELF_EXPANDED_MARGIN: f64 = 0.0;

/// 灵动岛态悬浮胶囊窗口逻辑尺寸（内部胶囊保持 288×66，左右各留 22px、上下各留 23px 透明安全边距以完整容纳光环与阴影）。
pub const SHELF_ISLAND_WIDTH: f64 = 332.0;
pub const SHELF_ISLAND_HEIGHT: f64 = 112.0;

/// 灵动岛态贴边安全边距（透明留白已内置于窗口四周，此处归零保持胶囊距屏边轻盈视觉距离）。
pub const SHELF_ISLAND_MARGIN: f64 = 0.0;

/// 悬浮胶囊模式枚举编码（0=collapsed, 1=island, 2=expanded）。
const SHELF_MODE_COLLAPSED: u8 = 0;
const SHELF_MODE_ISLAND: u8 = 1;
const SHELF_MODE_EXPANDED: u8 = 2;

/// 全局退出标记：为 true 时允许 `main` 窗口真正关闭，否则拦截缩入系统托盘/顶部菜单栏。
static EXITING: AtomicBool = AtomicBool::new(false);

/// 记录当前灵动岛是否由原本隐藏态触发的临时探出（temporary_peek）。
/// 与 `SHELF_ACTIVE_MODE` 配合：临时探出期间不改写 `engine.shelf_state().visible`，
/// 倒计时结束可退回隐藏态，按全局热键则转为展开常显。
static SHELF_TEMP_PEEK: AtomicBool = AtomicBool::new(false);

/// 当前悬浮胶囊激活模式（0=collapsed, 1=island, 2=expanded）。
/// 切换停靠边（左/右）时据此保留当前正在展示的窗口几何尺寸，防止灵动岛或展开卡被裁切。
static SHELF_ACTIVE_MODE: AtomicU8 = AtomicU8::new(SHELF_MODE_COLLAPSED);

/// 悬浮胶囊垂直停靠锚点千分比（0=工作区顶部，500=垂直居中，1000=工作区底部）。
static SHELF_Y_PERMILLE: AtomicU16 = AtomicU16::new(500);

/// 贴边垂直拖拽会话快照（由宿主读取系统光标物理坐标，消除 WebView 坐标反馈抖动）。
#[derive(Debug, Clone, Copy)]
struct ShelfDragSession {
    start_cursor_phys_y: Option<f64>,
    start_win_phys_y: f64,
    target_w: f64,
    target_h: f64,
    margin: f64,
}

static SHELF_DRAG_SESSION: Mutex<Option<ShelfDragSession>> = Mutex::new(None);

/// 初始化或同步悬浮胶囊垂直停靠锚点千分比（钳位至 `0..=1000`）。
pub fn init_shelf_y_permille(permille: u16) {
    clear_shelf_drag_session();
    SHELF_Y_PERMILLE.store(permille.min(1000), Ordering::SeqCst);
}

fn clear_shelf_drag_session() {
    if let Ok(mut guard) = SHELF_DRAG_SESSION.lock() {
        *guard = None;
    }
}

/// 返回当前激活模式对应的逻辑尺寸与贴边边距。
fn active_shelf_dimensions() -> (f64, f64, f64) {
    match SHELF_ACTIVE_MODE.load(Ordering::SeqCst) {
        SHELF_MODE_ISLAND => (SHELF_ISLAND_WIDTH, SHELF_ISLAND_HEIGHT, SHELF_ISLAND_MARGIN),
        SHELF_MODE_EXPANDED => (
            SHELF_EXPANDED_WIDTH,
            SHELF_EXPANDED_HEIGHT,
            SHELF_EXPANDED_MARGIN,
        ),
        _ => (SHELF_COLLAPSED_WIDTH, SHELF_COLLAPSED_HEIGHT, 0.0),
    }
}

/// 按 `permille`（`0..=1000`）以收起态胶囊垂直轨道为基准计算锚点中心，并将目标窗口逻辑 Y 严格钳位在工作区内。
fn compute_shelf_anchored_y_logical(
    area_y: f64,
    area_h: f64,
    target_h: f64,
    permille: u16,
) -> f64 {
    let ratio = (permille.min(1000) as f64) / 1000.0;
    let collapsed_span = (area_h - SHELF_COLLAPSED_HEIGHT).max(0.0);
    let anchor_center_y = area_y + SHELF_COLLAPSED_HEIGHT / 2.0 + collapsed_span * ratio;
    let max_y = (area_y + area_h - target_h).max(area_y);
    (anchor_center_y - target_h / 2.0).clamp(area_y, max_y)
}

/// 按物理像素工作区与千分比计算目标窗口物理 Y 坐标（严格钳位在工作区内）。
fn compute_shelf_anchored_y_phys(
    area_y: i32,
    area_h: i32,
    phys_h: i32,
    scale: f64,
    permille: u16,
) -> i32 {
    let ratio = (permille.min(1000) as f64) / 1000.0;
    let collapsed_phys_h = SHELF_COLLAPSED_HEIGHT * scale;
    let collapsed_span = (area_h as f64 - collapsed_phys_h).max(0.0);
    let anchor_center_y = area_y as f64 + collapsed_phys_h / 2.0 + collapsed_span * ratio;
    let max_y = area_y + (area_h - phys_h).max(0);
    ((anchor_center_y - phys_h as f64 / 2.0).round() as i32).clamp(area_y, max_y)
}

/// 由窗口当前物理顶部 Y 与物理高度反推并更新 `SHELF_Y_PERMILLE`（`0..=1000`）。
fn update_permille_from_phys_y(
    area_y: i32,
    area_h: i32,
    phys_y: i32,
    phys_h: i32,
    scale: f64,
) -> u16 {
    let collapsed_phys_h = SHELF_COLLAPSED_HEIGHT * scale;
    let collapsed_span = (area_h as f64 - collapsed_phys_h).max(0.0);
    if collapsed_span <= 1.0 {
        SHELF_Y_PERMILLE.store(500, Ordering::SeqCst);
        return 500;
    }
    let center_y = phys_y as f64 + phys_h as f64 / 2.0;
    let norm = ((center_y - (area_y as f64 + collapsed_phys_h / 2.0)) / collapsed_span)
        .clamp(0.0, 1.0);
    let permille = (norm * 1000.0).round() as u16;
    SHELF_Y_PERMILLE.store(permille, Ordering::SeqCst);
    permille
}

/// 标记应用进入真正退出流程，放行主窗口关闭事件。
pub fn mark_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

/// 查询当前是否处于真正退出流程中。
pub fn is_exiting() -> bool {
    EXITING.load(Ordering::SeqCst)
}

/// 为 `main` 窗口启用平台原生硬件圆角与自然投影：
/// - Windows 11：通过 DWM `DWMWA_WINDOW_CORNER_PREFERENCE` 启用原生圆角与抗锯齿投影（Win10 静默忽略）；
/// - macOS：通过 AppKit 启用 `Titled | FullSizeContentView` 获得 WindowServer 原生硬件圆角与阴影，同时隐藏系统标题栏文字、分割线与交通灯按钮；
/// - 其他平台：静默忽略。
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
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{
            NSTitlebarSeparatorStyle, NSWindow, NSWindowButton, NSWindowStyleMask,
            NSWindowTitleVisibility,
        };

        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            if let Ok(ns_window_ptr) = window.ns_window() {
                if !ns_window_ptr.is_null() {
                    let ns_window = unsafe { &*ns_window_ptr.cast::<NSWindow>() };
                    // 启用 Titled + FullSizeContentView 赋予 WindowServer 原生硬件圆角、投影与缩放能力，同时内容区铺满整窗不留系统标题栏条。
                    let style_mask = NSWindowStyleMask::Titled
                        | NSWindowStyleMask::Closable
                        | NSWindowStyleMask::Miniaturizable
                        | NSWindowStyleMask::Resizable
                        | NSWindowStyleMask::FullSizeContentView;
                    ns_window.setStyleMask(style_mask);
                    // tao 创建的 Borderless 窗口直接调用 setStyleMask 后须恢复 firstResponder，避免键盘事件失效。
                    if let Some(view) = ns_window.contentView() {
                        ns_window.makeFirstResponder(Some(&view));
                    }
                    ns_window.setTitlebarAppearsTransparent(true);
                    ns_window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
                    ns_window.setTitlebarSeparatorStyle(NSTitlebarSeparatorStyle::None);

                    // 隐藏系统三颗交通灯按钮，避免与 QDrop 自绘顶栏冲突。
                    for button_kind in [
                        NSWindowButton::CloseButton,
                        NSWindowButton::MiniaturizeButton,
                        NSWindowButton::ZoomButton,
                    ] {
                        if let Some(button) = ns_window.standardWindowButton(button_kind) {
                            button.setHidden(true);
                        }
                    }

                    ns_window.setMovableByWindowBackground(false);
                    ns_window.setHasShadow(true);
                    ns_window.invalidateShadow();
                }
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = app;
    }
}

/// 将应用主题偏好同步至 `main` 与 `shelf` 窗口的原生外观（macOS 边缘发丝高光/投影/原生菜单、Windows 系统菜单等）。
pub fn apply_window_theme(app: &AppHandle, pref: ThemePreference) {
    let target = match pref {
        ThemePreference::Light => Some(tauri::Theme::Light),
        ThemePreference::Dark => Some(tauri::Theme::Dark),
        ThemePreference::System => None,
    };
    for label in [MAIN_WINDOW_LABEL, SHELF_WINDOW_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_theme(target);
        }
    }
}

/// 在 macOS 上为 `shelf` 透明悬浮窗启用跨桌面 Space 与全屏辅助层显示，并显式关闭系统矩形阴影。
/// 其他平台为静默空操作。
pub fn apply_shelf_window_macos_style(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};

        if let Some(window) = app.get_webview_window(SHELF_WINDOW_LABEL) {
            if let Ok(ns_window_ptr) = window.ns_window() {
                if !ns_window_ptr.is_null() {
                    let ns_window = unsafe { &*ns_window_ptr.cast::<NSWindow>() };
                    ns_window.setCollectionBehavior(
                        NSWindowCollectionBehavior::CanJoinAllSpaces
                            | NSWindowCollectionBehavior::FullScreenAuxiliary,
                    );
                    ns_window.setHasShadow(false);
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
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

/// 在不抢占键盘焦点的前提下显示 `shelf` 窗口（Windows 使用 `SW_SHOWNOACTIVATE`，macOS 使用 `orderFrontRegardless`）。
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

    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWindow;

        let shelf_clone = shelf.clone();
        if shelf
            .run_on_main_thread(move || {
                let _ = shelf_clone.set_always_on_top(true);
                if let Ok(ns_window_ptr) = shelf_clone.ns_window() {
                    if !ns_window_ptr.is_null() {
                        let ns_window = unsafe { &*ns_window_ptr.cast::<NSWindow>() };
                        ns_window.orderFrontRegardless();
                        return;
                    }
                }
                let _ = shelf_clone.show();
            })
            .is_ok()
        {
            return Ok(());
        }
    }

    let _ = shelf.set_always_on_top(true);
    shelf
        .show()
        .map_err(|e| format!("显示悬浮胶囊失败: {}", e))?;
    Ok(())
}

/// 按指定逻辑尺寸与贴边安全边距定位 `shelf` 窗口（按 `SHELF_Y_PERMILLE` 锚定并钳位在工作区内）。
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

    let permille = SHELF_Y_PERMILLE.load(Ordering::SeqCst);

    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let area = m.work_area();

        #[cfg(target_os = "windows")]
        if scale > 0.0 {
            if let Ok(hwnd) = shelf.hwnd() {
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
                let phys_y = compute_shelf_anchored_y_phys(
                    area.position.y,
                    area.size.height as i32,
                    phys_h,
                    scale,
                    permille,
                );

                let ok = unsafe {
                    SetWindowPos(
                        hwnd.0 as isize,
                        0,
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

        let safe_scale = if scale > 0.0 { scale } else { 1.0 };
        let area_x = area.position.x as f64 / safe_scale;
        let area_y = area.position.y as f64 / safe_scale;
        let area_w = area.size.width as f64 / safe_scale;
        let area_h = area.size.height as f64 / safe_scale;

        let x = if dock_left {
            area_x + margin
        } else {
            area_x + area_w - target_w - margin
        };
        let y = compute_shelf_anchored_y_logical(area_y, area_h, target_h, permille);

        // macOS AppKit 的 NSWindow::setContentSize: 固定左下角而非左上角，
        // 统一先 set_size 再 set_position，确保 setFrameTopLeftPoint 最终生效，
        // 避免右侧停靠放大时 Y 轴向上跳出菜单栏或缩小下压 Dock。
        #[cfg(target_os = "macos")]
        {
            shelf
                .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
                .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;
            shelf
                .set_position(Position::Logical(LogicalPosition::new(x, y)))
                .map_err(|e| format!("定位悬浮胶囊失败: {}", e))?;
        }

        #[cfg(not(target_os = "macos"))]
        {
            // 变大且靠右停靠时先定位再放大，避免右侧展开瞬间越界闪烁；变小时先缩小再定位。
            let growing = shelf
                .inner_size()
                .ok()
                .map(|cur| {
                    let cur_w = cur.width as f64 / safe_scale;
                    let cur_h = cur.height as f64 / safe_scale;
                    target_w > cur_w + 0.5 || target_h > cur_h + 0.5
                })
                .unwrap_or(true);

            if growing && !dock_left {
                shelf
                    .set_position(Position::Logical(LogicalPosition::new(x, y)))
                    .map_err(|e| format!("定位悬浮胶囊失败: {}", e))?;
                shelf
                    .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
                    .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;
            } else {
                shelf
                    .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
                    .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;
                shelf
                    .set_position(Position::Logical(LogicalPosition::new(x, y)))
                    .map_err(|e| format!("定位悬浮胶囊失败: {}", e))?;
            }
        }
        return Ok(());
    }

    shelf
        .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
        .map_err(|e| format!("调整悬浮胶囊尺寸失败: {}", e))?;

    Ok(())
}

/// 按当前激活模式重定位悬浮胶囊（切换停靠边或垂直锚点变更时保留当前尺寸，避免裁切）。
pub fn reposition_shelf_for_edge(app: &AppHandle, dock_left: bool) -> Result<(), String> {
    clear_shelf_drag_session();
    let (target_w, target_h, margin) = active_shelf_dimensions();
    position_shelf_window_rect(app, target_w, target_h, margin, dock_left)
}

/// 开始贴边垂直拖拽：记录起始系统光标物理 Y 与当前悬浮窗物理 Y，后续拖拽仅沿停靠边上下滑动。
pub fn begin_shelf_y_drag(app: &AppHandle) -> Result<(), String> {
    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;
    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| shelf.current_monitor().ok().flatten());

    let (target_w, target_h, margin) = active_shelf_dimensions();
    let start_cursor_phys_y = app.cursor_position().ok().map(|p| p.y);

    let start_win_phys_y = shelf
        .outer_position()
        .ok()
        .map(|p| p.y as f64)
        .or_else(|| {
            monitor.map(|m| {
                let scale = m.scale_factor();
                let safe_scale = if scale > 0.0 { scale } else { 1.0 };
                let area = m.work_area();
                let phys_h = (target_h * safe_scale).round() as i32;
                compute_shelf_anchored_y_phys(
                    area.position.y,
                    area.size.height as i32,
                    phys_h,
                    safe_scale,
                    SHELF_Y_PERMILLE.load(Ordering::SeqCst),
                ) as f64
            })
        })
        .unwrap_or(0.0);

    if let Ok(mut guard) = SHELF_DRAG_SESSION.lock() {
        *guard = Some(ShelfDragSession {
            start_cursor_phys_y,
            start_win_phys_y,
            target_w,
            target_h,
            margin,
        });
    }
    Ok(())
}

/// 执行贴边垂直拖拽：严格锁定停靠侧 X 坐标（左缘只沿左缘上下、右缘只沿右缘上下），并将 Y 钳位在工作区内。
pub fn drag_shelf_y(
    app: &AppHandle,
    engine: &QDropEngine,
    delta_y_logical: f64,
) -> Result<(), String> {
    let session = SHELF_DRAG_SESSION
        .lock()
        .ok()
        .and_then(|g| *g);
    let Some(session) = session else {
        return Ok(());
    };

    let shelf = app
        .get_webview_window(SHELF_WINDOW_LABEL)
        .ok_or_else(|| "未找到悬浮胶囊窗口".to_string())?;
    let Some(m) = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| shelf.current_monitor().ok().flatten())
    else {
        return Ok(());
    };

    let scale = m.scale_factor();
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    let area = m.work_area();
    let dock_left = engine.settings().shelf_edge == "left";

    let phys_w = (session.target_w * safe_scale).round() as i32;
    let phys_h = (session.target_h * safe_scale).round() as i32;
    let phys_margin = (session.margin * safe_scale).round() as i32;
    let phys_x = if dock_left {
        area.position.x + phys_margin
    } else {
        area.position.x + area.size.width as i32 - phys_w - phys_margin
    };

    let safe_delta = if delta_y_logical.is_finite() {
        delta_y_logical
    } else {
        0.0
    };
    let phys_delta_y = match (session.start_cursor_phys_y, app.cursor_position().ok()) {
        (Some(start_cy), Some(now_c)) => {
            #[cfg(target_os = "macos")]
            {
                // tao macOS 下 cursor_position() 始终按 primary_monitor().scale_factor() 换算物理像素，
                // 混合 DPI 副屏拖拽时需换算回目标屏幕物理像素坐标系（同 DPI 下因子恒为 1.0）。
                let cursor_scale = app
                    .primary_monitor()
                    .ok()
                    .flatten()
                    .map(|pm| pm.scale_factor())
                    .filter(|&s| s > 0.0)
                    .unwrap_or(safe_scale);
                (now_c.y - start_cy) * (safe_scale / cursor_scale)
            }
            #[cfg(not(target_os = "macos"))]
            {
                now_c.y - start_cy
            }
        }
        _ => safe_delta * safe_scale,
    };

    let min_phys_y = area.position.y;
    let max_phys_y = area.position.y + (area.size.height as i32 - phys_h).max(0);
    let clamped_phys_y = (session.start_win_phys_y + phys_delta_y)
        .round()
        .clamp(min_phys_y as f64, max_phys_y as f64) as i32;

    update_permille_from_phys_y(
        area.position.y,
        area.size.height as i32,
        clamped_phys_y,
        phys_h,
        safe_scale,
    );

    #[cfg(target_os = "windows")]
    if scale > 0.0 {
        if let Ok(hwnd) = shelf.hwnd() {
            const SWP_NOSIZE: u32 = 0x0001;
            const SWP_NOZORDER: u32 = 0x0004;
            const SWP_NOACTIVATE: u32 = 0x0010;
            let ok = unsafe {
                SetWindowPos(
                    hwnd.0 as isize,
                    0,
                    phys_x,
                    clamped_phys_y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                )
            };
            if ok != 0 {
                return Ok(());
            }
        }
    }

    shelf
        .set_position(Position::Logical(LogicalPosition::new(
            phys_x as f64 / safe_scale,
            clamped_phys_y as f64 / safe_scale,
        )))
        .map_err(|e| format!("拖动定位悬浮胶囊失败: {}", e))?;
    Ok(())
}

/// 结束贴边垂直拖拽，清理会话快照并将最终垂直锚点千分比持久化到 `settings.json`。
pub fn end_shelf_y_drag(engine: &QDropEngine) -> Result<u16, String> {
    clear_shelf_drag_session();
    let permille = SHELF_Y_PERMILLE.load(Ordering::SeqCst).min(1000);
    let mut settings = engine.settings();
    if settings.shelf_y_permille != permille {
        settings.shelf_y_permille = permille;
        engine
            .update_settings(settings)
            .map_err(|e| e.to_string())?;
    }
    Ok(permille)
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
    clear_shelf_drag_session();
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
    clear_shelf_drag_session();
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
/// - `"island"`：贴边显示 `332×112`（含透明留白，内胶囊 `288×66`）水平灵动岛，
///   Windows 使用 `SW_SHOWNOACTIVATE`、macOS 使用 `orderFrontRegardless` 绝不抢占焦点；
/// - `"collapsed"`：若为临时 peek 且原本隐藏则优雅隐藏，否则缩回 `108×144` 贴边胶囊；
/// - `"expanded"`：清除临时 peek 标记，调整为 `368×468`（内卡片 `324×424`）完整投递卡片并显示。
pub fn set_shelf_mode(
    app: &AppHandle,
    engine: &QDropEngine,
    mode: &str,
    temporary_peek: bool,
) -> Result<(), String> {
    clear_shelf_drag_session();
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
            } else if !shelf.is_visible().unwrap_or(false) {
                // 避免热键隐藏与前端收起竞态下虚标 visible=true，亦不意外弹出已隐藏窗口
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
