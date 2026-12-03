// Voice inside the app: the Rust side listens and reads the words, this file shows it happening.
//
// One session at a time. On the home face the whole screen comes alive: ribbons of light run out
// to both sides of the character and swell with the voice. In a conversation the microphone button
// pulses instead and the words land in the text box.
(function () {
  'use strict';

  const T = window.__TAURI__;
  const call = (name, args) => (T ? T.core.invoke(name, args || {}) : Promise.reject(new Error('Voice needs the Edge Relay app.')));
  const $ = (id) => document.getElementById(id);
  const errorText = (e) => (typeof e === 'string' ? e : (e && e.message) || 'Voice could not start.');

  let job = null; // { mode, onText, onPartial, onFail }
  let phase = 'idle'; // idle | starting | listening | reading | note
  let heard = false;
  let target = 0; // loudness last reported, 0 to 1
  let level = 0; // what is drawn: follows target smoothly
  let energy = 0; // slower follower, for the glow
  let shown = 0; // how far the effect has faded in, 0 to 1
  let raf = 0;
  let last = 0;
  let noteTimer = 0;
  let levelAt = 0;

  const active = () => phase === 'starting' || phase === 'listening' || phase === 'reading';

  function caption(text, kind) {
    const cap = $('voiceCap');
    cap.textContent = text;
    cap.dataset.kind = kind || '';
  }

  function setPhase(next) {
    phase = next;
    const root = $('pod');
    root.dataset.voice = job && next !== 'idle' ? job.mode + ':' + next : '';
    $('voice').hidden = !(job && job.mode === 'home' && next !== 'idle');
    $('chatMic').classList.toggle('is-live', !!job && job.mode === 'chat' && active());
    if (next !== 'idle' && !raf) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  }

  function end() {
    job = null;
    target = 0;
    setPhase('idle');
  }

  function start(options) {
    if (active()) return;
    clearTimeout(noteTimer);
    job = options;
    heard = false;
    target = 0;
    caption('Listening', '');
    setPhase('starting');
    call('voice_start').catch((e) => fail(errorText(e)));
  }

  /** Stop listening and use what was said. */
  function stop() {
    if (phase === 'listening' || phase === 'starting') call('voice_stop').catch(() => {});
  }

  function cancel() {
    if (phase === 'note') {
      clearTimeout(noteTimer);
      return end();
    }
    if (!active()) return;
    call('voice_cancel').catch(() => {});
    end();
  }

  function fail(detail) {
    const j = job;
    end();
    if (j && j.onFail) j.onFail(detail);
  }

  /** A note on the home face that goes away by itself. */
  function note(text) {
    if (!job || job.mode !== 'home') return end();
    phase = 'idle'; // the session is over: the note takes its place
    say(text, 2600);
  }

  /** Say something under the character on the home face, whether or not anything was listening. */
  function say(text, ms) {
    if (active()) return;
    clearTimeout(noteTimer);
    job = { mode: 'home' };
    caption(text, 'note');
    target = 0;
    setPhase('note');
    noteTimer = setTimeout(end, ms || 2600);
  }

  function onEvent(m) {
    if (!job) return;
    switch (m.state) {
      case 'loading':
        caption('Getting ready', '');
        break;
      case 'listening':
        if (phase === 'starting') setPhase('listening');
        caption('Listening', '');
        break;
      case 'level':
        target = Math.max(0, Math.min(1, +m.level || 0));
        levelAt = performance.now();
        if (m.heard && !heard) heard = true;
        break;
      case 'partial':
        if (phase !== 'listening') break;
        if (job.mode === 'home') caption(m.text.length > 96 ? '\u2026' + m.text.slice(-94) : m.text, 'words');
        if (job.onPartial) job.onPartial(m.text);
        break;
      case 'transcribing':
        target = 0;
        setPhase('reading');
        if (job.mode === 'home' && $('voiceCap').dataset.kind !== 'words') caption('Got it', '');
        break;
      case 'done': {
        const j = job;
        end();
        if (j.onText) j.onText(m.text);
        break;
      }
      case 'empty':
        if (job.onPartial) job.onPartial('');
        note('I did not catch that. Tap me to try again.');
        break;
      case 'cancelled':
        end();
        break;
      case 'error':
        fail(m.detail || 'Voice stopped.');
        break;
    }
  }

  // ------------------------------------------------------------ the picture
  // Three ribbons on each side of the character. Each is a sum of slow travelling waves, so the
  // shape never repeats, and their height follows the voice. Drawn on every display frame.
  const RIBBONS = [
    { hue: 'rgba(240, 150, 115,', speed: 1.0, freq: 1.0, gain: 1.0, width: 2.6, alpha: 0.95 },
    { hue: 'rgba(217, 119, 87,', speed: -0.7, freq: 1.7, gain: 0.72, width: 2.0, alpha: 0.6 },
    { hue: 'rgba(250, 205, 170,', speed: 1.45, freq: 2.6, gain: 0.45, width: 1.4, alpha: 0.45 },
  ];

  function frame(now) {
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    // No loudness for a while means the reports stopped: let the picture settle.
    if (now - levelAt > 250) target *= 0.9;
    const goal = phase === 'listening' || phase === 'starting' ? target : 0;
    // Rise quickly, fall gently: reads as lively without flicker.
    level += (goal - level) * Math.min(1, dt * (goal > level ? 18 : 6));
    energy += (level - energy) * Math.min(1, dt * 3);
    const want = phase === 'idle' || phase === 'note' ? 0 : 1; // a note is words only
    shown += (want - shown) * Math.min(1, dt * 7);

    const home = job ? job.mode === 'home' : !$('voice').hidden;
    if (home) draw(now / 1000);
    document.documentElement.style.setProperty('--voice', level.toFixed(3));

    if (phase === 'idle' && shown < 0.01) {
      shown = 0;
      level = 0;
      raf = 0;
      document.documentElement.style.setProperty('--voice', '0');
      const c = $('voiceFx');
      c.getContext('2d').clearRect(0, 0, c.width, c.height);
      return;
    }
    raf = requestAnimationFrame(frame);
  }

  function draw(t) {
    const canvas = $('voiceFx');
    const box = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(box.width * scale);
    const H = Math.round(box.height * scale);
    if (!W || !H) return;
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, W, H);
    const cx = W / 2;
    const cy = H * 0.52;
    const hole = Math.min(H * 0.39, W * 0.2); // the character's space: ribbons start outside it
    const reading = phase === 'reading';
    const idle = 0.07 + 0.03 * Math.sin(t * 1.6); // a slow breath while waiting for a voice
    const amp = H * 0.3 * (idle + level * 0.95) * shown;

    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.globalCompositeOperation = 'lighter';
    for (const side of [-1, 1]) {
      const span = cx - hole;
      if (span <= 8) break;
      for (const r of RIBBONS) {
        const fade = g.createLinearGradient(cx + side * hole, 0, cx + side * (hole + span), 0);
        fade.addColorStop(0, r.hue + '0)');
        fade.addColorStop(0.16, r.hue + r.alpha * shown + ')');
        fade.addColorStop(0.7, r.hue + r.alpha * 0.5 * shown + ')');
        fade.addColorStop(1, r.hue + '0)');
        g.strokeStyle = fade;
        g.lineWidth = r.width * scale * (1 + level * 1.4);
        g.beginPath();
        const steps = 96;
        for (let i = 0; i <= steps; i++) {
          const u = i / steps; // 0 at the character, 1 at the edge of the screen
          const x = cx + side * (hole + u * span);
          const k = u * 9 * r.freq;
          const travel = t * 2.2 * r.speed;
          const wave =
            Math.sin(k - travel) * 0.55 +
            Math.sin(k * 2.3 - travel * 1.7 + side) * 0.3 +
            Math.sin(k * 0.6 + travel * 0.5) * 0.25;
          // Tallest a little way out from the character, flat at both ends.
          const envelope = Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.15)), 0.8) * (1 - u * 0.45);
          const y = cy + wave * envelope * amp * r.gain * (reading ? 0.25 : 1);
          if (i) g.lineTo(x, y);
          else g.moveTo(x, y);
        }
        g.stroke();
      }
    }

    // A ring of light round the character: swells with the voice, turns while the words are read.
    const base = hole * 0.86;
    const ringR = base + hole * 0.16 * energy;
    const glow = g.createRadialGradient(cx, cy, base * 0.72, cx, cy, ringR * 1.32);
    glow.addColorStop(0, 'rgba(217, 119, 87, 0)');
    glow.addColorStop(0.62, 'rgba(217, 119, 87,' + (0.1 + 0.32 * energy) * shown + ')');
    glow.addColorStop(1, 'rgba(217, 119, 87, 0)');
    g.fillStyle = glow;
    g.beginPath();
    g.arc(cx, cy, ringR * 1.32, 0, Math.PI * 2);
    g.fill();

    g.lineWidth = (2 + 3 * level) * scale;
    if (reading) {
      for (let i = 0; i < 3; i++) {
        const a = t * 3.2 + (i * Math.PI * 2) / 3;
        g.strokeStyle = 'rgba(240, 150, 115,' + 0.85 * shown + ')';
        g.beginPath();
        g.arc(cx, cy, ringR, a, a + 0.9);
        g.stroke();
      }
    } else {
      g.strokeStyle = 'rgba(240, 150, 115,' + (0.35 + 0.55 * level) * shown + ')';
      g.beginPath();
      const n = 120;
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2;
        const wobble = Math.sin(a * 5 + t * 2.4) * 0.5 + Math.sin(a * 3 - t * 1.7) * 0.5;
        const rr = ringR + wobble * hole * 0.05 * (0.25 + level * 1.6);
        const x = cx + Math.cos(a) * rr;
        const y = cy + Math.sin(a) * rr;
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      }
      g.closePath();
      g.stroke();
    }
    g.globalCompositeOperation = 'source-over';
  }

  function attach() {
    $('voiceCancel').addEventListener('click', (e) => {
      e.stopPropagation();
      cancel();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && active()) cancel();
    });
  }

  window.RelayVoice = { attach, start, stop, cancel, say, onEvent, active, phase: () => phase };
})();
