//! 局域网 IPv4 网卡枚举、分类评分与安全端口探测（纯 Rust）。
//!
//! 重点规则：
//! - 过滤 loopback (`127.*`)、APIPA (`169.254.*`)、Fake-IP (`198.18.*`/`198.19.*`)、未指定/多播地址
//! - **必须保留并正确标注 Windows 移动热点 `192.168.137.1`**
//! - 友好标注 `Wi-Fi` / `以太网` / `移动热点` / `VPN` / `虚拟网卡` / `其他`

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, TcpListener};
#[cfg(target_os = "macos")]
use std::sync::OnceLock;

use crate::types::NetworkInterfaceInfo;

/// 网卡逻辑分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterfaceCategory {
    Wifi,
    Ethernet,
    Hotspot,
    Vpn,
    Virtual,
    Other,
}

impl InterfaceCategory {
    pub fn label_zh(self) -> &'static str {
        match self {
            Self::Wifi => "Wi-Fi",
            Self::Ethernet => "以太网",
            Self::Hotspot => "移动热点",
            Self::Vpn => "VPN",
            Self::Virtual => "虚拟网卡",
            Self::Other => "其他网卡",
        }
    }
}

/// 判断 IPv4 地址是否应该被直接排除（loopback / APIPA / Fake-IP / 多播 / 未指定）。
pub fn is_excluded_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast() {
        return true;
    }
    // APIPA 169.254.0.0/16
    if octets[0] == 169 && octets[1] == 254 {
        return true;
    }
    // Fake-IP 198.18.0.0/15 (Clash/Mihomo/sing-box 常用 benchmark 网段)
    if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
        return true;
    }
    false
}

/// 判断是否为 RFC 1918 私有网段。
fn is_private_lan(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

/// 判断是否为 CGNAT / Tailscale 网段 (`100.64.0.0/10`)。
fn is_cgnat_range(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

/// 解析 `networksetup -listallhardwareports` 输出，建立小写设备名（如 `en0`）到真实硬件端口类别的映射。
pub fn parse_macos_hardware_ports(output: &str) -> HashMap<String, InterfaceCategory> {
    let mut map = HashMap::new();
    let mut current_category: Option<InterfaceCategory> = None;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            current_category = None;
            continue;
        }
        if let Some(port_name) = line.strip_prefix("Hardware Port:") {
            let port_lower = port_name.trim().to_ascii_lowercase();
            current_category = if port_lower.contains("bridge") {
                None
            } else if port_lower.contains("wi-fi") || port_lower.contains("airport") {
                Some(InterfaceCategory::Wifi)
            } else if port_lower.contains("ethernet")
                || port_lower.contains("lan")
                || port_lower.contains("usb")
                || port_lower.contains("thunderbolt")
            {
                Some(InterfaceCategory::Ethernet)
            } else {
                None
            };
        } else if let Some(dev_name) = line.strip_prefix("Device:") {
            let dev_lower = dev_name.trim().to_ascii_lowercase();
            if !dev_lower.is_empty() {
                if let Some(cat) = current_category {
                    map.insert(dev_lower, cat);
                }
            }
            current_category = None;
        }
    }

    map
}

/// 在 macOS 上通过 `networksetup -listallhardwareports` 查询并缓存真实硬件端口类别，
/// 避免将 Mac mini / Mac Studio / iMac 的有线 `en0` 误判为 Wi-Fi。
#[cfg(target_os = "macos")]
fn macos_hardware_ports() -> &'static HashMap<String, InterfaceCategory> {
    static CACHE: OnceLock<HashMap<String, InterfaceCategory>> = OnceLock::new();
    CACHE.get_or_init(|| {
        let output = match std::process::Command::new("networksetup")
            .arg("-listallhardwareports")
            .output()
        {
            Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).into_owned(),
            Ok(out) => {
                tracing::warn!(
                    "执行 networksetup -listallhardwareports 返回非零状态: {}",
                    out.status
                );
                return HashMap::new();
            }
            Err(err) => {
                tracing::warn!("调用 networksetup -listallhardwareports 失败: {}", err);
                return HashMap::new();
            }
        };
        parse_macos_hardware_ports(&output)
    })
}

/// 纯函数：根据网卡名称、IPv4 地址与可选 macOS 硬件端口映射进行过滤、分类与优先级评分。
/// 传入 `Some(ports)` 时按 macOS 硬件映射规则（不盲目将未映射的 `en*` 判为以太网）；传入 `None` 时按非 macOS 通用规则。
pub fn classify_interface_with_macos_ports(
    name: &str,
    ip: Ipv4Addr,
    is_loopback: bool,
    active_ip: Option<&str>,
    macos_ports: Option<&HashMap<String, InterfaceCategory>>,
) -> Option<NetworkInterfaceInfo> {
    if is_loopback || is_excluded_ipv4(ip) {
        return None;
    }

    let lower = name.to_ascii_lowercase();
    let octets = ip.octets();
    let ip_str = ip.to_string();

    // Windows 移动热点固定网段 192.168.137.1（优先级高，绝不误杀！）
    let is_windows_hotspot_ip = octets[0] == 192 && octets[1] == 168 && octets[2] == 137;
    let is_hotspot_name = lower.contains("hotspot")
        || lower.contains("wi-fi direct")
        || lower.contains("wifi direct")
        || lower.contains("local area connection*")
        || lower == "bridge100"
        || name.contains("移动热点")
        || name.contains("本地连接*");

    let is_vpn_name = [
        "tun",
        "tap",
        "wg",
        "wireguard",
        "clash",
        "mihomo",
        "flclash",
        "sing-box",
        "tailscale",
        "zerotier",
        "openvpn",
        "vpn",
        "utun",
        "ppp",
        "sangfor",
        "easyconnect",
        "meta",
        "nekobox",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
        || is_cgnat_range(ip);

    let is_virtual_name = [
        "docker",
        "wsl",
        "vethernet",
        "hyper-v",
        "vmware",
        "vmnet",
        "virtualbox",
        "vbox",
        "veth",
        "br-",
        "virbr",
        "podman",
        "kube",
        "loopback",
        "teredo",
        "isatap",
        "awdl",
        "llw",
        "anpi",
        "bridge",
    ]
    .iter()
    .any(|kw| lower.contains(kw));

    let is_wifi_name = lower.contains("wi-fi")
        || lower.contains("wifi")
        || lower.contains("wlan")
        || lower.contains("wireless")
        || lower.contains("airport")
        || name.contains("无线");

    let is_ethernet_name = if macos_ports.is_some() {
        lower.contains("ethernet") || lower.contains("eth") || name.contains("以太网")
    } else {
        lower.contains("ethernet")
            || lower.contains("eth")
            || lower.starts_with("en")
            || name.contains("以太网")
    };

    let macos_port_category = macos_ports.and_then(|ports| ports.get(&lower).copied());

    let category = if is_windows_hotspot_ip || is_hotspot_name {
        InterfaceCategory::Hotspot
    } else if is_vpn_name {
        InterfaceCategory::Vpn
    } else if is_virtual_name {
        InterfaceCategory::Virtual
    } else if let Some(cat) = macos_port_category {
        cat
    } else if is_wifi_name {
        InterfaceCategory::Wifi
    } else if is_ethernet_name {
        InterfaceCategory::Ethernet
    } else {
        InterfaceCategory::Other
    };

    let mut score: i32 = match category {
        InterfaceCategory::Wifi => 100,
        InterfaceCategory::Ethernet => 95,
        InterfaceCategory::Hotspot => 80,
        InterfaceCategory::Other => 60,
        InterfaceCategory::Vpn => 20,
        InterfaceCategory::Virtual => 10,
    };

    if is_private_lan(ip) {
        if octets[0] == 192 && octets[1] == 168 {
            score += 10;
        } else if octets[0] == 10 {
            score += 6;
        } else {
            score += 4;
        }
    } else if category == InterfaceCategory::Other {
        score -= 30;
    }

    // 针对 192.168.137.1 网关地址额外微调，确保在无物理网段时稳居第一
    if ip == Ipv4Addr::new(192, 168, 137, 1) {
        score = score.max(92);
    }

    let is_active = active_ip.map(|a| a == ip_str).unwrap_or(false);
    let display_name = format!("{} · {}", category.label_zh(), name);

    Some(NetworkInterfaceInfo {
        name: name.to_string(),
        display_name,
        ip: ip_str,
        is_virtual: category == InterfaceCategory::Virtual,
        is_vpn: category == InterfaceCategory::Vpn,
        is_hotspot: category == InterfaceCategory::Hotspot,
        is_loopback: false,
        score,
        is_active,
    })
}

/// 纯函数：根据当前宿主平台规则过滤、分类并评分网卡（macOS 自动使用缓存的真实硬件端口映射）。
pub fn classify_interface(
    name: &str,
    ip: Ipv4Addr,
    is_loopback: bool,
    active_ip: Option<&str>,
) -> Option<NetworkInterfaceInfo> {
    #[cfg(target_os = "macos")]
    let ports = Some(macos_hardware_ports());
    #[cfg(not(target_os = "macos"))]
    let ports: Option<&HashMap<String, InterfaceCategory>> = None;

    classify_interface_with_macos_ports(name, ip, is_loopback, active_ip, ports)
}

/// 枚举本机全部可用的局域网 IPv4 网卡并按推荐优先级降序排列。
pub fn list_interfaces(active_ip: Option<&str>) -> Vec<NetworkInterfaceInfo> {
    let mut results: Vec<NetworkInterfaceInfo> = Vec::new();
    let ifaces = match if_addrs::get_if_addrs() {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!("枚举网卡失败: {}", err);
            return results;
        }
    };

    for iface in ifaces {
        if let IpAddr::V4(ipv4) = iface.addr.ip() {
            if let Some(info) =
                classify_interface(&iface.name, ipv4, iface.is_loopback(), active_ip)
            {
                // 去重相同 IP
                if !results.iter().any(|existing| existing.ip == info.ip) {
                    results.push(info);
                }
            }
        }
    }

    results.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.ip.cmp(&b.ip)));
    results
}

/// 从网卡列表中选出推荐 IPv4 地址（缺省回落 `127.0.0.1`）。
pub fn recommended_ip(interfaces: &[NetworkInterfaceInfo]) -> String {
    if let Some(best) = interfaces.first() {
        return best.ip.clone();
    }
    "127.0.0.1".to_string()
}

/// 探测从 `preferred_port` 起可用的 TCP 端口（最多连续尝试 100 个）。
pub fn find_available_port(preferred_port: u16) -> u16 {
    let start = if preferred_port == 0 {
        8080
    } else {
        preferred_port
    };
    for offset in 0u16..100 {
        let port = start.saturating_add(offset);
        if port == 0 {
            continue;
        }
        if TcpListener::bind(("0.0.0.0", port)).is_ok() {
            return port;
        }
    }
    // 回落系统随机空闲端口
    TcpListener::bind(("0.0.0.0", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(start)
}

/// 根据当前网卡信息标记 `is_active`。
pub fn mark_active(interfaces: &mut [NetworkInterfaceInfo], active_ip: &str) {
    for iface in interfaces.iter_mut() {
        iface.is_active = iface.ip == active_ip;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_macos_hardware_ports() {
        let sample = "\
Hardware Port: Ethernet
Device: en0
Ethernet Address: 00:11:22:33:44:55

Hardware Port: Wi-Fi
Device: en1
Ethernet Address: 66:77:88:99:aa:bb

Hardware Port: USB 10/100/1000 LAN
Device: en5
Ethernet Address: aa:bb:cc:dd:ee:ff

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 11:22:33:44:55:66

Hardware Port: AirPort
Device: en2
Ethernet Address: 22:33:44:55:66:77

Hardware Port: Bluetooth PAN
Device: en6
Ethernet Address: 33:44:55:66:77:88
";
        let parsed = parse_macos_hardware_ports(sample);
        assert_eq!(parsed.get("en0"), Some(&InterfaceCategory::Ethernet));
        assert_eq!(parsed.get("en1"), Some(&InterfaceCategory::Wifi));
        assert_eq!(parsed.get("en5"), Some(&InterfaceCategory::Ethernet));
        assert_eq!(parsed.get("bridge0"), None);
        assert_eq!(parsed.get("en2"), Some(&InterfaceCategory::Wifi));
        assert_eq!(parsed.get("en6"), None);
    }
}
