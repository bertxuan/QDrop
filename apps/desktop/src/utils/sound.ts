/**
 * QDrop 极简水滴声景（Tactile Soundscape）
 * 全部基于纯 Web Audio API 实时合成，零外部音频依赖。
 * 音量克制柔和，静音或浏览器限制自动播放时静默忽略。
 */

let sharedCtx: AudioContext | null = null;
let cachedNoiseBuffer: AudioBuffer | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtor) return null;
  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new AudioCtor();
    cachedNoiseBuffer = null;
  }
  return sharedCtx;
}

function resumeIfSuspended(ctx: AudioContext): void {
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
}

function getSoftNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedNoiseBuffer && cachedNoiseBuffer.sampleRate === ctx.sampleRate) {
    return cachedNoiseBuffer;
  }
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.45));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // 轻柔一阶低通塑形，避免刺耳白噪
  let last = 0;
  for (let i = 0; i < length; i += 1) {
    const white = Math.random() * 2 - 1;
    last = last * 0.62 + white * 0.38;
    data[i] = last;
  }
  cachedNoiseBuffer = buffer;
  return buffer;
}

/** 极轻清脆的 18ms 水珠刻度「嗒」（切换页签 / 拖动经过刻度） */
export function playTabTick(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    resumeIfSuspended(ctx);

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1480, now);
    osc.frequency.exponentialRampToValueAtTime(920, now + 0.018);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.032, now + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.026);
  } catch {
    // 静音或环境限制时静默忽略
  }
}

/** 手机扫码上线时的空灵上行三音泛音和弦（E5 → B5 → E6） */
export function playConnectChord(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    resumeIfSuspended(ctx);

    const now = ctx.currentTime;
    const notes: Array<{ freq: number; delay: number; peak: number; dur: number }> = [
      { freq: 659.25, delay: 0.0, peak: 0.044, dur: 0.56 }, // E5
      { freq: 987.77, delay: 0.085, peak: 0.04, dur: 0.58 }, // B5
      { freq: 1318.51, delay: 0.175, peak: 0.036, dur: 0.64 }, // E6
    ];

    for (const note of notes) {
      const t0 = now + note.delay;
      const osc = ctx.createOscillator();
      const harmonic = ctx.createOscillator();
      const gain = ctx.createGain();
      const harmGain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, t0);

      // 极轻高八度泛音增加空气感透明度
      harmonic.type = 'triangle';
      harmonic.frequency.setValueAtTime(note.freq * 2, t0);

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(note.peak, t0 + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.dur);

      harmGain.gain.setValueAtTime(0.0001, t0);
      harmGain.gain.exponentialRampToValueAtTime(note.peak * 0.18, t0 + 0.014);
      harmGain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.dur * 0.55);

      osc.connect(gain);
      harmonic.connect(harmGain);
      gain.connect(ctx.destination);
      harmGain.connect(ctx.destination);

      osc.start(t0);
      harmonic.start(t0);
      osc.stop(t0 + note.dur + 0.03);
      harmonic.stop(t0 + note.dur * 0.6 + 0.03);
    }
  } catch {
    // 静音或环境限制时静默忽略
  }
}

/** 雷达引力甩传 / 声呐扫描时的柔和气流「咻」（频率滑音 + 柔和滤噪） */
export function playCometLaunch(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    resumeIfSuspended(ctx);

    const now = ctx.currentTime;

    // 柔和滤噪气流层
    const noise = ctx.createBufferSource();
    noise.buffer = getSoftNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.setValueAtTime(2.3, now);
    filter.frequency.setValueAtTime(620, now);
    filter.frequency.exponentialRampToValueAtTime(2500, now + 0.13);
    filter.frequency.exponentialRampToValueAtTime(880, now + 0.31);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.0001, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.036, now + 0.06);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.33);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.35);

    // 轻盈流星滑音层
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(380, now);
    osc.frequency.exponentialRampToValueAtTime(1180, now + 0.14);
    osc.frequency.exponentialRampToValueAtTime(640, now + 0.28);

    oscGain.gain.setValueAtTime(0.0001, now);
    oscGain.gain.exponentialRampToValueAtTime(0.026, now + 0.045);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.32);
  } catch {
    // 静音或环境限制时静默忽略
  }
}

/** 收到文件 / 发送完成时的清脆双音水滴声 */
export function playSoftChime(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    resumeIfSuspended(ctx);

    const now = ctx.currentTime;

    // 第一音：柔和的 C6 → E6 水滴起音
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(1046.5, now); // C6
    osc1.frequency.exponentialRampToValueAtTime(1318.5, now + 0.055); // E6
    gain1.gain.setValueAtTime(0.0001, now);
    gain1.gain.exponentialRampToValueAtTime(0.068, now + 0.014);
    gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.23);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.25);

    // 第二音：轻盈上扬泛音 G6
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1568.0, now + 0.072); // G6
    gain2.gain.setValueAtTime(0.0001, now + 0.072);
    gain2.gain.exponentialRampToValueAtTime(0.048, now + 0.088);
    gain2.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(now + 0.072);
    osc2.stop(now + 0.37);
  } catch {
    // 静音或浏览器限制自动播放时静默忽略
  }
}

/** 删除条目时的轻柔空气「噗」（短促低频下潜 + 极轻气音） */
export function playAirPop(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    resumeIfSuspended(ctx);

    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(340, now);
    osc.frequency.exponentialRampToValueAtTime(98, now + 0.088);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.052, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.098);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.11);

    // 极轻空气感尾部
    const noise = ctx.createBufferSource();
    noise.buffer = getSoftNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(950, now);
    filter.frequency.exponentialRampToValueAtTime(260, now + 0.06);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.0001, now);
    nGain.gain.exponentialRampToValueAtTime(0.018, now + 0.006);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);

    noise.connect(filter);
    filter.connect(nGain);
    nGain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.075);
  } catch {
    // 静音或环境限制时静默忽略
  }
}
