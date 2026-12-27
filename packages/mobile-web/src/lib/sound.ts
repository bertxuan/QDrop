/**
 * QDrop H5 极简水滴声景引擎（纯 Web Audio API，零外部资源）。
 *
 * 所有播放方法在静音、浏览器 autoplay 策略拦截或环境不支持时均静默吞错，
 * 绝不抛出异常干扰主业务交互。
 */

type AudioContextCtor = typeof AudioContext;

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: {
    type: string;
  };
}

const FALLBACK_SAMPLE_RATE = 22050;
const FALLBACK_DURATION_SEC = 0.038;
const FALLBACK_POOL_SIZE = 2;

let sharedCtx: AudioContext | null = null;
let soundEnabled = true;
let pendingForegroundResume = false;
let fallbackDataUri: string | null = null;
let fallbackPool: HTMLAudioElement[] | null = null;
let fallbackCursor = 0;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * iOS 17+ 提示系统将音频会话设为 playback，避免受侧边静音拨片/默认 ambient 会话干扰。
 */
function ensureAudioSessionPlayback(): void {
  if (typeof navigator === 'undefined') return;
  try {
    const nav = navigator as NavigatorWithAudioSession;
    if (nav.audioSession && nav.audioSession.type !== 'playback') {
      nav.audioSession.type = 'playback';
    }
  } catch {
    // 忽略不支持或受限环境异常
  }
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return window.btoa(binary);
}

/**
 * 纯内存合成 38ms 清脆水滴敲击声（1280→740Hz 正弦滑音 + 2400Hz 柔和泛音，
 * 22050Hz 16-bit mono PCM，生成体积 < 2.5KB，零外部资源、零网络请求）。
 */
function buildTickWavDataUri(): string | null {
  if (typeof window === 'undefined' || typeof window.btoa !== 'function') return null;
  try {
    const sampleRate = FALLBACK_SAMPLE_RATE;
    const frameCount = Math.round(sampleRate * FALLBACK_DURATION_SEC);
    const dataSize = frameCount * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeAscii = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i += 1) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    // 标准 44 字节 RIFF/WAVE PCM 头
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataSize, true);

    const mainFreqStart = 1280;
    const mainFreqEnd = 740;
    const mainSweepDur = 0.032;
    const overtoneFreq = 2400;
    const fadeOutStart = FALLBACK_DURATION_SEC - 0.0025;

    let mainPhase = 0;
    let overPhase = 0;

    for (let i = 0; i < frameCount; i += 1) {
      const t = i / sampleRate;

      const sweepRatio = Math.min(1, t / mainSweepDur);
      const mainFreq = mainFreqStart * Math.pow(mainFreqEnd / mainFreqStart, sweepRatio);
      mainPhase += (2 * Math.PI * mainFreq) / sampleRate;

      const mainEnv = t < 0.003 ? t / 0.003 : Math.exp(-((t - 0.003) / 0.011));

      overPhase += (2 * Math.PI * overtoneFreq) / sampleRate;
      const overEnv =
        t < 0.02
          ? t < 0.002
            ? t / 0.002
            : Math.exp(-((t - 0.002) / 0.006))
          : 0;

      const tailFade = t > fadeOutStart ? Math.max(0, (FALLBACK_DURATION_SEC - t) / 0.0025) : 1;

      const sample =
        (Math.sin(mainPhase) * mainEnv * 0.6 + Math.sin(overPhase) * overEnv * 0.2) * tailFade;
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }

    return `data:audio/wav;base64,${encodeBytesToBase64(new Uint8Array(buffer))}`;
  } catch {
    return null;
  }
}

function initFallbackAudio(): HTMLAudioElement[] | null {
  if (fallbackPool) return fallbackPool;
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;

  try {
    if (!fallbackDataUri) {
      fallbackDataUri = buildTickWavDataUri();
    }
    if (!fallbackDataUri) return null;

    const pool: HTMLAudioElement[] = [];
    for (let i = 0; i < FALLBACK_POOL_SIZE; i += 1) {
      const el = new Audio(fallbackDataUri);
      el.preload = 'auto';
      el.volume = 0.85;
      el.setAttribute('playsinline', '');
      el.setAttribute('webkit-playsinline', '');
      const inlineEl = el as HTMLAudioElement & { playsInline?: boolean };
      try {
        inlineEl.playsInline = true;
      } catch {
        // ignore
      }
      try {
        el.load();
      } catch {
        // ignore
      }
      pool.push(el);
    }
    fallbackPool = pool;
    return fallbackPool;
  } catch {
    return null;
  }
}

function playFallbackTick(): void {
  if (!soundEnabled) return;
  try {
    const pool = initFallbackAudio();
    if (!pool || pool.length === 0) return;

    const el = pool[fallbackCursor];
    fallbackCursor = (fallbackCursor + 1) % pool.length;

    try {
      el.currentTime = 0;
    } catch {
      // ignore seek errors before metadata is ready
    }

    const p = el.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        // 忽略受限环境拒绝播放
      });
    }
  } catch {
    // ignore
  }
}

// WAV <audio> 池改为惰性初始化：仅在首次 unlockAudioContext() 或 playTabTick() 真正需要时创建，静音用户零多余开销

function ensureContext(): AudioContext | null {
  if (!soundEnabled) return null;
  try {
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    if (!sharedCtx || sharedCtx.state === 'closed') {
      sharedCtx = new Ctor();
    }
    return sharedCtx;
  } catch {
    return null;
  }
}

function playSilentKick(ctx: AudioContext): void {
  try {
    const buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    // 忽略受限环境异常
  }
}

function safeResume(ctx: AudioContext): Promise<void> | null {
  try {
    if (ctx.state === 'running') return null;
    const p = ctx.resume();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (ctx.state === 'running') {
          pendingForegroundResume = false;
        }
      }).catch(() => {
        // 忽略 autoplay 策略拒绝
      });
      return p;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 若当前 AudioContext 已处于 running 状态则立即同步发声；
 * 否则先异步 resume()，待真正恢复后再按最新 currentTime 排程，避免声音被吃掉。
 */
function withRunningContext(fn: (ctx: AudioContext) => void): void {
  if (!soundEnabled) return;
  try {
    const ctx = ensureContext();
    if (!ctx) return;

    if (ctx.state === 'running') {
      fn(ctx);
      return;
    }

    ensureAudioSessionPlayback();
    const p = safeResume(ctx);
    if (p) {
      p.then(() => {
        if (!soundEnabled || ctx.state !== 'running') return;
        try {
          fn(ctx);
        } catch {
          // ignore
        }
      }).catch(() => {
        // ignore
      });
    }
  } catch {
    // ignore
  }
}

export function setSoundEnabled(enabled: boolean): void {
  soundEnabled = enabled;
}

/**
 * 页面从后台 / 锁屏切回前台时调用，标记需要在下一次用户手势中重新确认音频会话与恢复上下文。
 */
export function markAudioNeedsResume(): void {
  pendingForegroundResume = true;
}

/**
 * 在同步用户手势（touchstart / touchend / pointerdown / click）内按真实状态唤醒音频硬件。
 * 只要 ctx.state !== 'running'（含 'suspended' 与 iOS 非标准 'interrupted'）均持续尝试恢复。
 */
export function unlockAudioContext(): void {
  if (!soundEnabled) return;
  try {
    initFallbackAudio();
    const ctx = ensureContext();
    if (!ctx) {
      ensureAudioSessionPlayback();
      return;
    }

    // 快速短路：已 running 且无需前台恢复时零开销返回
    if (ctx.state === 'running' && !pendingForegroundResume) {
      return;
    }

    ensureAudioSessionPlayback();

    if (ctx.state !== 'running') {
      safeResume(ctx);
      playSilentKick(ctx);
    } else if (pendingForegroundResume) {
      pendingForegroundResume = false;
      playSilentKick(ctx);
    }
  } catch {
    // ignore
  }
}

/**
 * 双层清脆水珠刻度「嗒」——用于 Tab 切换与拖动越格（优化移动端外放清晰度）。
 * 若 Web Audio 已 running 则走零延迟 Web Audio；否则同步走内存 PCM WAV <audio> 兜底并异步恢复 Web Audio，
 * 绝不双响、绝不静默丢音。
 */
export function playTabTick(): void {
  if (!soundEnabled) return;
  try {
    const ctx = ensureContext();
    if (!ctx || ctx.state !== 'running') {
      // 兜底播放：零延迟覆盖 iOS 首次拖动瞬间 Web Audio 尚未 running 的空白期
      playFallbackTick();
      if (ctx) {
        ensureAudioSessionPlayback();
        safeResume(ctx);
        playSilentKick(ctx);
      }
      return;
    }

    const now = ctx.currentTime;

    // 主音：清脆水滴下落 1280Hz -> 740Hz (32ms)
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1280, now);
    osc.frequency.exponentialRampToValueAtTime(740, now + 0.032);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.18, now + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.034);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.038);

    // 泛音：柔和玻璃微泛音 2400Hz (18ms)
    const overtone = ctx.createOscillator();
    const overGain = ctx.createGain();
    overtone.type = 'sine';
    overtone.frequency.setValueAtTime(2400, now);

    overGain.gain.setValueAtTime(0.0001, now);
    overGain.gain.linearRampToValueAtTime(0.06, now + 0.002);
    overGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);

    overtone.connect(overGain);
    overGain.connect(ctx.destination);
    overtone.start(now);
    overtone.stop(now + 0.024);
  } catch {
    // ignore
  }
}

/**
 * 上线双音上行泛音和弦——用于 WebSocket 连接成功极光脉冲。
 */
export function playConnectChord(): void {
  withRunningContext((ctx) => {
    const now = ctx.currentTime;
    const notes: Array<{ freq: number; delay: number; dur: number; amp: number }> = [
      { freq: 523.25, delay: 0, dur: 0.42, amp: 0.11 }, // C5
      { freq: 783.99, delay: 0.075, dur: 0.52, amp: 0.12 }, // G5
      { freq: 1046.5, delay: 0.135, dur: 0.44, amp: 0.05 }, // 轻柔泛音 C6
    ];

    for (const note of notes) {
      const start = now + note.delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(note.amp, start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.dur);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(start);
      osc.stop(start + note.dur + 0.02);
    }
  });
}

/**
 * 上滑隔空甩传微风「咻」——滤波白噪声 + 上扬正弦气流滑音。
 */
export function playFlickLaunch(): void {
  withRunningContext((ctx) => {
    const now = ctx.currentTime;
    const duration = 0.26;

    // 1) 轻柔上扬气流滑音
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(280, now);
    osc.frequency.exponentialRampToValueAtTime(1180, now + 0.19);
    osc.frequency.exponentialRampToValueAtTime(1420, now + duration);

    oscGain.gain.setValueAtTime(0.0001, now);
    oscGain.gain.linearRampToValueAtTime(0.1, now + 0.035);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);

    // 2) 短促带通噪声风尾
    const sampleRate = ctx.sampleRate || 44100;
    const frameCount = Math.max(1, Math.floor(sampleRate * 0.22));
    const buffer = ctx.createBuffer(1, frameCount, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < frameCount; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.setValueAtTime(2.4, now);
    filter.frequency.setValueAtTime(900, now);
    filter.frequency.exponentialRampToValueAtTime(3400, now + 0.2);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.0001, now);
    nGain.gain.linearRampToValueAtTime(0.09, now + 0.03);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

    noise.connect(filter);
    filter.connect(nGain);
    nGain.connect(ctx.destination);

    noise.start(now);
    noise.stop(now + 0.23);
  });
}

/**
 * 上传成功 / 收到新条目清脆水滴轻响。
 */
export function playSoftChime(): void {
  withRunningContext((ctx) => {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    const gain2 = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, now);
    osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.08);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);

    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1567.98, now + 0.045);

    gain2.gain.setValueAtTime(0.0001, now + 0.045);
    gain2.gain.linearRampToValueAtTime(0.05, now + 0.06);
    gain2.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.28);
    osc2.start(now + 0.045);
    osc2.stop(now + 0.3);
  });
}

/**
 * 删除轻柔空气「噗」。
 */
export function playAirPop(): void {
  withRunningContext((ctx) => {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(420, now);
    osc.frequency.exponentialRampToValueAtTime(140, now + 0.085);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.13, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.11);
  });
}
