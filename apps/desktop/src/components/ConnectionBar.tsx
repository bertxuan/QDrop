import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  Lock,
  QrCode,
  RefreshCw,
  Shield,
  ShieldCheck,
  Smartphone,
  Unlock,
  Wifi,
} from 'lucide-react';
import type {
  AccessMode,
  ConnectedClient,
  NetworkInterfaceInfo,
  RoomSecurityConfig,
} from '@qdrop/shared-types';
import { getPlatformLabel } from '../utils/format';

interface ConnectionBarProps {
  qrUrl: string;
  serverUrl: string;
  interfaces: NetworkInterfaceInfo[];
  clients: ConnectedClient[];
  security: RoomSecurityConfig;
  qrOpen: boolean;
  auroraActive?: boolean;
  refreshingNetwork?: boolean;
  onToggleQr: () => void;
  onSwitchNetwork: (interfaceName: string) => void;
  onRefreshNetwork: (silent?: boolean) => Promise<void> | void;
  onCopyLink: () => void;
  onUpdateSecurity: (next: RoomSecurityConfig) => void;
  onWarning?: (title: string, description?: string) => void;
}

const TTL_OPTIONS: { label: string; value: number | null }[] = [
  { label: '不限', value: null },
  { label: '10分钟', value: 600 },
  { label: '1小时', value: 3600 },
  { label: '24小时', value: 86400 },
];

export function ConnectionBar({
  qrUrl,
  serverUrl,
  interfaces,
  clients,
  security,
  qrOpen,
  auroraActive = false,
  refreshingNetwork = false,
  onToggleQr,
  onSwitchNetwork,
  onRefreshNetwork,
  onCopyLink,
  onUpdateSecurity,
  onWarning,
}: ConnectionBarProps) {
  const [netMenuOpen, setNetMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [secOpen, setSecOpen] = useState(false);
  const [pinDraft, setPinDraft] = useState(security.pin ?? '');
  const menuRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setPinDraft(security.pin ?? '');
  }, [security.pin]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!netMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setNetMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNetMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [netMenuOpen]);

  const activeIface =
    interfaces.find((iface) => iface.isActive) ?? interfaces[0] ?? null;

  const handleCopy = () => {
    onCopyLink();
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1600);
  };

  const regenerateToken = () => {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let token = 'qd_';
    for (let i = 0; i < 10; i += 1) {
      token += chars[Math.floor(Math.random() * chars.length)];
    }
    onUpdateSecurity({ ...security, token });
  };

  const handlePinToggle = () => {
    const nextRequire = !security.requirePin;
    const pinVal =
      nextRequire && (!pinDraft || pinDraft.length < 4)
        ? String(Math.floor(1000 + Math.random() * 9000))
        : pinDraft || null;
    setPinDraft(pinVal ?? '');
    onUpdateSecurity({ ...security, requirePin: nextRequire, pin: pinVal });
  };

  const handlePinBlur = () => {
    const normalized = pinDraft.replace(/\D/g, '').slice(0, 6);
    if (normalized.length > 0 && normalized.length < 4) {
      setPinDraft(security.pin ?? '');
      onWarning?.('PIN 码格式无效', '请输入 4-6 位数字，已恢复原值');
      return;
    }
    if (normalized.length === 0 && security.requirePin) {
      setPinDraft(security.pin ?? '');
      onWarning?.('PIN 码不能为空', '已恢复原值');
      return;
    }
    setPinDraft(normalized);
    if (normalized.length >= 4 && normalized !== security.pin) {
      onUpdateSecurity({ ...security, pin: normalized });
    }
  };

  const handleAccessMode = (mode: AccessMode) => {
    onUpdateSecurity({ ...security, accessMode: mode });
  };

  const friendlyName = activeIface
    ? `${activeIface.displayName} · ${activeIface.ip}`
    : serverUrl.replace(/^https?:\/\//, '');

  return (
    <div className="relative z-30 shrink-0 px-3.5 pb-2">
      {/* NameDrop 同款连接极光脉冲（新设备接入瞬间漫过顶栏） */}
      {auroraActive && (
        <div
          aria-hidden="true"
          className="animate-aurora-border pointer-events-none absolute inset-x-2 -top-1 bottom-0.5 rounded-[22px]"
          style={{
            background:
              'linear-gradient(100deg, rgba(0, 229, 212, 0.20) 0%, rgba(56, 189, 248, 0.18) 48%, rgba(13, 110, 255, 0.18) 100%)',
          }}
        />
      )}

      {/* 顶部轻盈连接胶囊行 */}
      <div className="relative flex items-center gap-1.5">
        {/* 网卡切换胶囊 */}
        <div ref={menuRef} className="relative min-w-0 flex-1">
          <button
            type="button"
            onClick={() => {
              setNetMenuOpen((v) => {
                const next = !v;
                if (next) {
                  void onRefreshNetwork(true);
                }
                return next;
              });
            }}
            className="glass-card flex h-8.5 w-full items-center gap-2 rounded-full px-3 text-left transition-all duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-[0.985]"
            title="切换访问网络"
          >
            <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
              <span
                className="animate-ripple absolute inline-flex h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--brand-cyan)' }}
              />
              <span
                className="relative inline-flex h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--brand-cyan)' }}
              />
            </span>
            <Wifi
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--text-brand)' }}
            />
            <span
              className="font-mono-tabular min-w-0 flex-1 truncate text-[12px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {friendlyName}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${netMenuOpen ? 'rotate-180' : ''}`}
              style={{ color: 'var(--text-tertiary)' }}
            />
          </button>

          {/* 网卡下拉菜单 */}
          {netMenuOpen && (
            <div
              className="animate-panel-in absolute top-10 left-0 z-50 w-full min-w-[260px] rounded-2xl p-1.5"
              style={{
                background: 'var(--bg-surface-solid)',
                border: '1px solid var(--border-default)',
                boxShadow: 'var(--shadow-lg)',
              }}
            >
              <div
                className="mb-1 border-b px-2.5 pt-1.5 pb-2"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div
                    className="text-[12px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    切换访问网络
                  </div>
                  <button
                    type="button"
                    disabled={refreshingNetwork}
                    onClick={() => void onRefreshNetwork(false)}
                    className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95 disabled:opacity-60"
                    style={{
                      color: 'var(--text-brand)',
                      background: 'var(--brand-gradient-soft)',
                    }}
                    title="重新扫描本机网卡与局域网节点"
                    aria-label="刷新网络列表"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${refreshingNetwork ? 'animate-spin' : ''}`}
                    />
                    <span>刷新</span>
                  </button>
                </div>
                <div
                  className="mt-0.5 text-[10.5px] leading-snug"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  决定手机扫码连接的网络，默认已选最佳
                </div>
              </div>
              <div className="flex flex-col gap-0.5">
                {interfaces.map((iface) => (
                  <button
                    key={iface.name}
                    type="button"
                    onClick={() => {
                      onSwitchNetwork(iface.name);
                      setNetMenuOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-inset)]"
                    style={{
                      background: iface.isActive
                        ? 'var(--brand-gradient-soft)'
                        : 'transparent',
                    }}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="truncate text-[12.5px] font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {iface.displayName}
                        </span>
                        {iface.isHotspot && (
                          <span
                            className="rounded-full px-1.5 py-[1px] text-[10px] font-medium"
                            style={{
                              background: 'var(--status-success-bg)',
                              color: 'var(--status-success)',
                            }}
                          >
                            热点
                          </span>
                        )}
                        {iface.isVpn && (
                          <span
                            className="rounded-full px-1.5 py-[1px] text-[10px] font-medium"
                            style={{
                              background: 'var(--status-warning-bg)',
                              color: 'var(--status-warning)',
                            }}
                          >
                            VPN
                          </span>
                        )}
                        {iface.isVirtual && !iface.isVpn && (
                          <span
                            className="rounded-full px-1.5 py-[1px] text-[10px]"
                            style={{
                              background: 'var(--bg-inset)',
                              color: 'var(--text-tertiary)',
                            }}
                          >
                            虚拟
                          </span>
                        )}
                      </div>
                      <div
                        className="font-mono-tabular mt-0.5 text-[11px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {iface.ip}
                      </div>
                    </div>
                    {iface.isActive && (
                      <Check
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: 'var(--text-brand)' }}
                      />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 一键复制链接 */}
        <button
          type="button"
          onClick={handleCopy}
          className="glass-card flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-full transition-all duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-92"
          style={{
            color: copied ? 'var(--status-success)' : 'var(--text-secondary)',
          }}
          title="复制房间访问链接"
          aria-label="复制链接"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>

        {/* 二维码展开按钮 */}
        <button
          type="button"
          onClick={onToggleQr}
          className="relative flex h-8.5 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-all duration-150 active:scale-95"
          style={{
            background: qrOpen ? 'var(--brand-gradient)' : 'var(--bg-surface)',
            color: qrOpen ? '#FFFFFF' : 'var(--text-primary)',
            border: qrOpen
              ? '1px solid transparent'
              : auroraActive
                ? '1px solid rgba(0, 229, 212, 0.72)'
                : '1px solid var(--border-subtle)',
            boxShadow: qrOpen || auroraActive ? 'var(--shadow-brand)' : 'var(--shadow-sm)',
          }}
          title={qrOpen ? '收起扫码卡片' : '展开扫码连接与安全锁'}
        >
          {auroraActive && (
            <span
              aria-hidden="true"
              className="animate-qr-ripple pointer-events-none absolute inset-0 rounded-full border-2"
              style={{ borderColor: '#00E5D4' }}
            />
          )}
          <QrCode className="h-3.5 w-3.5" />
          <span className="tabular-nums">{clients.length}</span>
        </button>
      </div>

      {/* 展开式青蓝描边二维码 + 已连设备 + 安全锁抽屉 */}
      {qrOpen && (
        <div className="glass-card animate-panel-in relative mt-2.5 overflow-hidden rounded-[20px] p-3.5">
          {auroraActive && (
            <div
              aria-hidden="true"
              className="animate-aurora-sweep pointer-events-none absolute inset-0"
              style={{
                background:
                  'linear-gradient(110deg, transparent 0%, rgba(0, 229, 212, 0.22) 38%, rgba(56, 189, 248, 0.22) 56%, transparent 100%)',
              }}
            />
          )}
          <div className="relative flex items-start gap-3.5">
            {/* 青蓝光环二维码（点击一键复制房间链接） */}
            <div className="relative shrink-0">
              {auroraActive && (
                <>
                  <span
                    aria-hidden="true"
                    className="animate-qr-ripple pointer-events-none absolute -inset-1 rounded-[24px] border-2"
                    style={{ borderColor: '#00E5D4' }}
                  />
                  <span
                    aria-hidden="true"
                    className="animate-qr-ripple pointer-events-none absolute -inset-1 rounded-[24px] border-2"
                    style={{
                      borderColor: '#38BDF8',
                      animationDelay: '180ms',
                    }}
                  />
                </>
              )}
              <div
                role="button"
                tabIndex={0}
                onClick={handleCopy}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleCopy();
                  }
                }}
                className="brand-ring-frame relative cursor-pointer transition-transform duration-150 hover:scale-[1.02] active:scale-[0.98]"
                title="点击复制房间链接"
                aria-label="点击复制房间链接"
              >
                <div className="flex items-center justify-center rounded-[18px] bg-white p-2">
                  <QRCodeSVG
                    value={qrUrl || serverUrl}
                    size={104}
                    level="M"
                    fgColor="#0F2136"
                    bgColor="#FFFFFF"
                  />
                </div>
              </div>
            </div>

            {/* 右侧连接态与安全快捷摘要 */}
            <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <span
                    className="text-[13px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    手机扫码即连
                  </span>
                  {security.requirePin ? (
                    <Lock
                      className="h-3 w-3"
                      style={{ color: 'var(--status-warning)' }}
                    />
                  ) : (
                    <ShieldCheck
                      className="h-3 w-3"
                      style={{ color: 'var(--status-success)' }}
                    />
                  )}
                </div>
                <div
                  className="mt-1.5 flex items-center gap-1 rounded-lg px-2 py-1"
                  style={{
                    background: 'var(--bg-inset)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <p
                    data-testid="qr-copyable-url"
                    className="selectable-text font-mono-tabular min-w-0 flex-1 select-text cursor-text break-all text-[11px] leading-snug"
                    style={{ color: 'var(--text-secondary)' }}
                    title={qrUrl || serverUrl}
                  >
                    {qrUrl || serverUrl}
                  </p>
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-surface-hover)] active:scale-92"
                    style={{
                      color: copied
                        ? 'var(--status-success)'
                        : 'var(--text-secondary)',
                    }}
                    title="复制完整链接"
                    aria-label="复制完整链接"
                  >
                    {copied ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
              </div>

              {/* 已连设备气泡 */}
              <div className="flex flex-wrap gap-1.5">
                {clients.length === 0 ? (
                  <span
                    className="rounded-full px-2 py-0.5 text-[11px]"
                    style={{
                      background: 'var(--bg-inset)',
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    等待手机扫码接入…
                  </span>
                ) : (
                  clients.map((cli) => (
                    <div
                      key={cli.clientId}
                      className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        background: 'var(--brand-gradient-soft)',
                        color: 'var(--text-primary)',
                      }}
                      title={`${cli.deviceName} · ${getPlatformLabel(cli.platform)} · ${cli.ip}`}
                    >
                      <span className="relative flex h-1.5 w-1.5">
                        <span
                          className="animate-ripple absolute inline-flex h-full w-full rounded-full"
                          style={{ backgroundColor: 'var(--brand-cyan)' }}
                        />
                        <span
                          className="relative inline-flex h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: 'var(--brand-cyan)' }}
                        />
                      </span>
                      <Smartphone
                        className="h-2.5 w-2.5"
                        style={{ color: 'var(--text-brand)' }}
                      />
                      <span className="max-w-[160px] truncate">{cli.deviceName}</span>
                    </div>
                  ))
                )}
              </div>

              {/* 安全抽屉触发按钮 */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSecOpen((v) => !v)}
                  className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-inset)]"
                  style={{
                    background: secOpen ? 'var(--bg-inset)' : 'transparent',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <Shield className="h-3 w-3" />
                  <span>安全锁</span>
                  <ChevronDown
                    className={`h-3 w-3 transition-transform duration-150 ${secOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                <span
                  className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                  style={{
                    background:
                      security.accessMode === 'readOnly'
                        ? 'var(--status-warning-bg)'
                        : 'var(--status-success-bg)',
                    color:
                      security.accessMode === 'readOnly'
                        ? 'var(--status-warning)'
                        : 'var(--status-success)',
                  }}
                >
                  {security.accessMode === 'readOnly' ? '只读' : '可读写'}
                </span>
              </div>
            </div>
          </div>

          {/* 安全锁配置抽屉 */}
          {secOpen && (
            <div
              className="animate-panel-in mt-3 flex flex-col gap-2.5 border-t pt-3"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {/* Token 开关 */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <KeyRound
                    className="h-3.5 w-3.5"
                    style={{ color: 'var(--text-brand)' }}
                  />
                  <span
                    className="text-[12px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    访问令牌 Token
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {security.tokenEnabled && (
                    <button
                      type="button"
                      onClick={regenerateToken}
                      className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
                      style={{ color: 'var(--text-tertiary)' }}
                      title="刷新 Token"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  )}
                  <SwitchPill
                    checked={security.tokenEnabled}
                    onChange={() =>
                      onUpdateSecurity({
                        ...security,
                        tokenEnabled: !security.tokenEnabled,
                      })
                    }
                  />
                </div>
              </div>

              {/* 固定令牌开关（默认关闭） */}
              {security.tokenEnabled && (
                <div className="flex flex-col gap-1 pl-5">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="text-[11.5px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      固定令牌（重启免重扫）
                    </span>
                    <SwitchPill
                      checked={Boolean(security.persistToken)}
                      onChange={() =>
                        onUpdateSecurity({
                          ...security,
                          persistToken: !security.persistToken,
                        })
                      }
                    />
                  </div>
                  <p
                    className="text-[10px] leading-snug"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    仅建议在家庭私网开启，随时可点上方刷新作废旧链接
                  </p>
                </div>
              )}

              {/* 4 位 PIN 码 */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {security.requirePin ? (
                    <Lock
                      className="h-3.5 w-3.5"
                      style={{ color: 'var(--status-warning)' }}
                    />
                  ) : (
                    <Unlock
                      className="h-3.5 w-3.5"
                      style={{ color: 'var(--text-tertiary)' }}
                    />
                  )}
                  <span
                    className="text-[12px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    PIN 解锁码
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {security.requirePin && (
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={pinDraft}
                      onChange={(e) =>
                        setPinDraft(e.target.value.replace(/\D/g, '').slice(0, 6))
                      }
                      onBlur={handlePinBlur}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handlePinBlur();
                      }}
                      placeholder="4位数字"
                      className="font-mono-tabular h-6.5 w-20 rounded-lg border px-2 text-center text-[12px] font-semibold outline-none focus:border-[var(--brand-blue)]"
                      style={{
                        background: 'var(--bg-inset)',
                        borderColor: 'var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  )}
                  <SwitchPill
                    checked={security.requirePin}
                    onChange={handlePinToggle}
                  />
                </div>
              </div>

              {/* 权限模式 */}
              <div className="flex items-center justify-between">
                <span
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  手机端权限
                </span>
                <div
                  className="flex rounded-full p-0.5"
                  style={{ background: 'var(--bg-inset)' }}
                >
                  {(['readWrite', 'readOnly'] as AccessMode[]).map((mode) => {
                    const active = security.accessMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => handleAccessMode(mode)}
                        className="rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-all duration-150"
                        style={{
                          background: active
                            ? 'var(--bg-surface-solid)'
                            : 'transparent',
                          color: active
                            ? 'var(--text-brand)'
                            : 'var(--text-secondary)',
                          boxShadow: active ? 'var(--shadow-sm)' : 'none',
                        }}
                      >
                        {mode === 'readWrite' ? '可读写' : '仅浏览'}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 默认过期时间 */}
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  默认有效期
                </span>
                <div className="flex flex-wrap justify-end gap-1">
                  {TTL_OPTIONS.map((opt) => {
                    const active = security.defaultTtlSecs === opt.value;
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() =>
                          onUpdateSecurity({
                            ...security,
                            defaultTtlSecs: opt.value,
                          })
                        }
                        className="rounded-full px-2 py-0.5 text-[11px] transition-all duration-150"
                        style={{
                          background: active
                            ? 'var(--brand-gradient-soft)'
                            : 'var(--bg-inset)',
                          color: active
                            ? 'var(--text-brand)'
                            : 'var(--text-secondary)',
                          fontWeight: active ? 600 : 400,
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SwitchPill({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onChange}
      className="relative h-5 w-9 shrink-0 overflow-hidden rounded-full p-[3px] transition-shadow duration-200 ease-out"
      style={{
        background: 'var(--bg-inset)',
        boxShadow: checked ? 'none' : 'inset 0 0 0 1px var(--border-default)',
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-full transition-opacity duration-200 ease-out"
        style={{
          background: 'var(--brand-gradient)',
          opacity: checked ? 1 : 0,
        }}
      />
      <span
        className={`relative z-10 block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-200 ease-out ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }`}
      />
    </button>
  );
}
