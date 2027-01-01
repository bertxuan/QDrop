import type {
  AppStateSnapshot,
  HistoryRecord,
} from '@qdrop/shared-types';

const now = Date.now();

/** 浏览器预览专用精致内联 SVG 缩略图，零外链依赖 */
const MOCK_HERO_THUMB =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#071521"/>
      <stop offset="50%" stop-color="#0a2540"/>
      <stop offset="100%" stop-color="#091b38"/>
    </linearGradient>
    <linearGradient id="orb" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#00E5D4"/>
      <stop offset="100%" stop-color="#0D6EFF"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="48%" r="45%">
      <stop offset="0%" stop-color="#00E5D4" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="#0D6EFF" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="480" height="300" fill="url(#bg)"/>
  <circle cx="240" cy="145" r="140" fill="url(#glow)"/>
  <rect x="112" y="58" width="256" height="176" rx="22" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.16)"/>
  <circle cx="240" cy="138" r="40" fill="none" stroke="url(#orb)" stroke-width="11"/>
  <path d="M268 166l24 24" stroke="url(#orb)" stroke-width="11" stroke-linecap="round"/>
  <circle cx="152" cy="86" r="5" fill="#00E5D4"/>
  <circle cx="170" cy="86" r="5" fill="#38BDF8" opacity="0.65"/>
  <circle cx="188" cy="86" r="5" fill="#64748B" opacity="0.5"/>
  <text x="240" y="214" text-anchor="middle" fill="#E2E8F0" font-family="system-ui,sans-serif" font-size="14" font-weight="600" letter-spacing="1.4">QDROP DESIGN SHOT</text>
</svg>`);

export function createMockState(): AppStateSnapshot {
  const token = 'qd2_demo_7f9k2m';
  const ip = '192.168.10.10';
  const port = 8080;
  const serverUrl = `http://${ip}:${port}`;

  return {
    serverRunning: true,
    serverUrl,
    qrUrl: `${serverUrl}/?t=${token}`,
    bindIp: ip,
    port,
    version: '1.0.4',
    interfaces: [
      {
        name: 'wlan0',
        displayName: 'Wi-Fi',
        ip: '192.168.10.10',
        isVirtual: false,
        isVpn: false,
        isHotspot: false,
        isLoopback: false,
        score: 98,
        isActive: true,
      },
      {
        name: 'hotspot0',
        displayName: '移动热点',
        ip: '192.168.137.1',
        isVirtual: false,
        isVpn: false,
        isHotspot: true,
        isLoopback: false,
        score: 82,
        isActive: false,
      },
      {
        name: 'tun0',
        displayName: 'Clash TUN',
        ip: '198.18.0.1',
        isVirtual: true,
        isVpn: true,
        isHotspot: false,
        isLoopback: false,
        score: 20,
        isActive: false,
      },
    ],
    items: [
      {
        id: 'item_img_01',
        kind: 'image',
        title: 'QDrop_视觉定稿_暗色毛玻璃.png',
        textContent: null,
        textMimeType: null,
        fileMeta: {
          fileName: 'QDrop_视觉定稿_暗色毛玻璃.png',
          mimeType: 'image/png',
          sizeBytes: 1_842_304,
          extension: 'png',
          sha256: 'b4d2a9e0f1c83211',
          hasThumbnail: true,
          downloadUrl: MOCK_HERO_THUMB,
          previewUrl: MOCK_HERO_THUMB,
          thumbnailUrl: MOCK_HERO_THUMB,
          localPath: 'C:\\Users\\demo\\Pictures\\QDrop_视觉定稿_暗色毛玻璃.png',
          width: 1920,
          height: 1200,
          durationSecs: null,
        },
        senderClientId: 'cli_mate60',
        senderDevice: 'Mate 70 Pro',
        fromHost: false,
        createdAt: now - 45_000,
        expiresAt: null,
        singleUse: false,
        downloadCount: 3,
      },
      {
        id: 'item_zip_02',
        kind: 'file',
        title: 'UI_设计素材包_v2.zip',
        textContent: null,
        textMimeType: null,
        fileMeta: {
          fileName: 'UI_设计素材包_v2.zip',
          mimeType: 'application/zip',
          sizeBytes: 48_920_120,
          extension: 'zip',
          sha256: '8f3e21b9d4c0a12b',
          hasThumbnail: false,
          downloadUrl: '/files/item_zip_02?download=1',
          previewUrl: null,
          thumbnailUrl: null,
          localPath: 'C:\\Users\\demo\\Downloads\\QDrop\\UI_设计素材包_v2.zip',
          width: null,
          height: null,
          durationSecs: null,
        },
        senderClientId: 'host',
        senderDevice: 'QDrop-Desktop',
        fromHost: true,
        createdAt: now - 160_000,
        expiresAt: now + 3_600_000,
        singleUse: false,
        downloadCount: 2,
      },
      {
        id: 'item_pdf_03',
        kind: 'file',
        title: 'QDrop_使用指南与快捷键手册.pdf',
        textContent: null,
        textMimeType: null,
        fileMeta: {
          fileName: 'QDrop_使用指南与快捷键手册.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 5_290_816,
          extension: 'pdf',
          sha256: '71a9c283d4f01922',
          hasThumbnail: false,
          downloadUrl: '/files/item_pdf_03?download=1',
          previewUrl: '/files/item_pdf_03?view=1',
          thumbnailUrl: null,
          localPath: 'C:\\Users\\demo\\Documents\\QDrop_使用指南与快捷键手册.pdf',
          width: null,
          height: null,
          durationSecs: null,
        },
        senderClientId: 'cli_pixel9',
        senderDevice: 'Pixel 9 Pro',
        fromHost: false,
        createdAt: now - 420_000,
        expiresAt: null,
        singleUse: false,
        downloadCount: 1,
      },
      {
        id: 'item_pkg_04',
        kind: 'package',
        title: 'QDrop-Companion-1.0.0.apk',
        textContent: null,
        textMimeType: null,
        fileMeta: {
          fileName: 'QDrop-Companion-1.0.0.apk',
          mimeType: 'application/vnd.android.package-archive',
          sizeBytes: 24_680_448,
          extension: 'apk',
          sha256: '1c7a90b2ef41d305',
          hasThumbnail: false,
          downloadUrl: '/files/item_pkg_04?download=1',
          previewUrl: null,
          thumbnailUrl: null,
          localPath: 'C:\\Users\\demo\\Downloads\\QDrop\\QDrop-Companion-1.0.0.apk',
          width: null,
          height: null,
          durationSecs: null,
        },
        senderClientId: 'host',
        senderDevice: 'QDrop-Desktop',
        fromHost: true,
        createdAt: now - 900_000,
        expiresAt: null,
        singleUse: false,
        downloadCount: 1,
      },
      {
        id: 'item_txt_05',
        kind: 'text',
        title: '剪贴板文本',
        textContent:
          '会议纪要要点：\n1. 首页卡片圆角统一 18px，维持毛玻璃通透层次\n2. 手机扫码后支持直接存全部原图与 ZIP 打包下载',
        textMimeType: 'text/plain',
        fileMeta: null,
        senderClientId: 'host',
        senderDevice: 'QDrop-Desktop',
        fromHost: true,
        createdAt: now - 1_500_000,
        expiresAt: now + 7_200_000,
        singleUse: true,
        downloadCount: 0,
      },
    ],
    collab: {
      content: `# 协作速记 · QDrop\n\n- [x] 完成桌面端无边框主窗与 QDrop 悬浮舱\n- [x] 支持手机零安装扫码传图、文档与剪贴板\n- [ ] 真机测试 Mate 70 Pro 扫码上传 4K 视频\n- [ ] 整理设计素材并一键打包 ZIP 归档\n\n> 提示：此文档与手机端 PWA 实时双向同步，支持中文输入法防抖。`,
      version: 4,
      updatedAt: now - 180_000,
      updatedByClientId: 'cli_mate60',
      updatedByDevice: 'Mate 70 Pro',
    },
    clients: [
      {
        clientId: 'cli_mate60',
        deviceName: 'Mate 70 Pro',
        platform: 'harmonyOs',
        ip: '192.168.10.21',
        userAgent: 'HarmonyOS ArkWeb/5.0',
        pinVerified: true,
        connectedAt: now - 600_000,
        lastActiveAt: now - 25_000,
      },
      {
        clientId: 'cli_pixel9',
        deviceName: 'Pixel 9 Pro',
        platform: 'android',
        ip: '192.168.10.22',
        userAgent: 'Chrome/134 Mobile',
        pinVerified: true,
        connectedAt: now - 1_200_000,
        lastActiveAt: now - 110_000,
      },
    ],
    peers: [
      {
        id: 'peer_mbp_studio',
        name: 'Studio MacBook Pro',
        platform: 'macos',
        ip: '192.168.10.31',
        port: 8080,
        baseUrl: 'http://192.168.10.31:8080',
        version: '1.0.4',
        lastSeenAt: now - 8_000,
        acceptsDirectDrop: true,
      },
      {
        id: 'peer_linux_nas',
        name: 'Home-NAS Build Box',
        platform: 'linux',
        ip: '192.168.10.32',
        port: 8080,
        baseUrl: 'http://192.168.10.32:8080',
        version: '1.0.4',
        lastSeenAt: now - 19_000,
        acceptsDirectDrop: true,
      },
    ],
    transfers: [
      {
        transferId: 'tr_demo_01',
        itemId: 'item_zip_02',
        fileName: 'UI_设计素材包_v2.zip',
        direction: 'upload',
        status: 'active',
        bytesTransferred: 31_240_000,
        totalBytes: 48_920_120,
        speedBytesPerSec: 18_450_000,
        progressPercent: 63.8,
        etaSecs: 1,
        clientId: 'cli_mate60',
        deviceName: 'Mate 70 Pro',
        error: null,
        updatedAt: now - 1_200,
      },
    ],
    security: {
      tokenEnabled: true,
      token,
      persistToken: false,
      requirePin: false,
      pin: '2048',
      accessMode: 'readWrite',
      defaultTtlSecs: 3600,
      defaultSingleUse: false,
    },
    settings: {
      deviceName: 'QDrop-Desktop',
      downloadDir: 'C:\\Users\\demo\\Downloads\\QDrop',
      preferredPort: 8080,
      preferredInterface: 'wlan0',
      theme: 'light',
      autoOpenReceived: false,
      soundEnabled: true,
      globalHotkeyShelf: 'Alt+Shift+Q',
      globalHotkeyClipboard: 'Alt+Shift+V',
      launchOnStartup: false,
      startMinimizedToTray: false,
      shelfEdge: 'right',
      shelfYPermille: 500,
    },
    shelf: {
      visible: true,
      expanded: false,
      itemCount: 5,
      activeTransfers: 1,
    },
    hostPinSession: 'host_demo',
    updatedAt: now,
  };
}

export function createMockHistory(): HistoryRecord[] {
  return [
    {
      id: 'hist_01',
      itemId: 'item_img_01',
      kind: 'image',
      direction: 'upload',
      title: 'QDrop_视觉定稿_暗色毛玻璃.png',
      fileName: 'QDrop_视觉定稿_暗色毛玻璃.png',
      localPath: 'C:\\Users\\demo\\Downloads\\QDrop\\QDrop_视觉定稿_暗色毛玻璃.png',
      textPreview: null,
      sizeBytes: 1_842_304,
      durationMs: 210,
      avgSpeedBytesPerSec: 8_772_876,
      peerDevice: 'Mate 70 Pro · 192.168.10.21',
      sha256: 'b4d2a9e0f1c83211',
      status: 'completed',
      error: null,
      createdAt: now - 420_000,
    },
    {
      id: 'hist_02',
      itemId: 'item_zip_02',
      kind: 'file',
      direction: 'download',
      title: 'UI_设计素材包_v2.zip',
      fileName: 'UI_设计素材包_v2.zip',
      localPath: 'C:\\Users\\demo\\Downloads\\QDrop\\UI_设计素材包_v2.zip',
      textPreview: null,
      sizeBytes: 48_920_120,
      durationMs: 3_420,
      avgSpeedBytesPerSec: 14_304_128,
      peerDevice: 'Mate 70 Pro · 192.168.10.21',
      sha256: '8f3e21b9d4c0a12b',
      status: 'completed',
      error: null,
      createdAt: now - 680_000,
    },
    {
      id: 'hist_03',
      itemId: 'item_pdf_03',
      kind: 'file',
      direction: 'peerSend',
      title: 'QDrop_使用指南与快捷键手册.pdf',
      fileName: 'QDrop_使用指南与快捷键手册.pdf',
      localPath: 'C:\\Users\\demo\\Documents\\QDrop_使用指南与快捷键手册.pdf',
      textPreview: null,
      sizeBytes: 5_290_816,
      durationMs: 380,
      avgSpeedBytesPerSec: 13_923_200,
      peerDevice: 'Studio MacBook Pro · 192.168.10.31',
      sha256: '71a9c283d4f01922',
      status: 'completed',
      error: null,
      createdAt: now - 1_100_000,
    },
    {
      id: 'hist_04',
      itemId: null,
      kind: 'text',
      direction: 'download',
      title: '会议纪要片段',
      fileName: null,
      localPath: null,
      textPreview: '首页卡片圆角统一 18px，维持毛玻璃通透层次',
      sizeBytes: 64,
      durationMs: 12,
      avgSpeedBytesPerSec: 5_333,
      peerDevice: 'Pixel 9 Pro · 192.168.10.22',
      sha256: null,
      status: 'completed',
      error: null,
      createdAt: now - 2_800_000,
    },
  ];
}
