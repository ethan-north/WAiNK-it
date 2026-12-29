// Synthesised UI sounds (Web Audio), so no audio files are needed.

const MUTE_KEY = "waink.muted";
let ctx = null;
let muted = false;
try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch { /* storage blocked */ }

function audio() {
  if (!ctx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    ctx = new Ctor();
  }
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

function tone({ freq, to, dur, type = "sine", vol = 0.12, at = 0 }) {
  const c = audio();
  if (!c || muted) return;
  const t = c.currentTime + at;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(vol, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain).connect(c.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

export const sound = {
  isMuted: () => muted,
  setMuted(value) {
    muted = value;
    try { localStorage.setItem(MUTE_KEY, value ? "1" : "0"); } catch { /* ignore */ }
  },
  // Call from a user gesture so the browser allows audio.
  unlock() { audio(); },
  // Rising sweep while the button is held. Returns a handle to stop it.
  sweep(seconds) {
    const c = audio();
    if (!c || muted) return { stop() {} };
    const t = c.currentTime;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(500, t);
    osc.frequency.exponentialRampToValueAtTime(1400, t + seconds);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.03, t + 0.05);
    osc.connect(gain).connect(c.destination);
    osc.start(t);
    let stopped = false;
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        const now = c.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0, now + 0.08);
        osc.stop(now + 0.1);
      },
    };
  },
  lock() {
    tone({ freq: 880, to: 1320, dur: 0.12, type: "triangle", vol: 0.15 });
    tone({ freq: 1320, dur: 0.18, type: "triangle", vol: 0.15, at: 0.12 });
  },
  success() {
    [660, 880, 1320].forEach((f, i) =>
      tone({ freq: f, dur: 0.16, vol: 0.12, at: i * 0.09 }));
  },
  error() {
    tone({ freq: 180, dur: 0.3, type: "square", vol: 0.05 });
  },
};
