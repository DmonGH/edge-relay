// Voice inside the app: the Rust side listens and reads the words, this file shows it happening.
//
// One session at a time. On the home face the character itself listens: it plays its listening
// scene, and its sound waves follow the voice. In a conversation the microphone button pulses
// instead and the words land in the text box.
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
  let shownScene = 0; // which of its voice scenes the home character plays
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
    // The home character plays its own scenes: listening, then sending while the words are read.
    const scene = job ? (next === 'starting' || next === 'listening' ? 1 : next === 'reading' ? 2 : 0) : 0;
    if (scene !== shownScene && window.RelayPod) {
      shownScene = scene;
      window.RelayPod.talk(scene);
    }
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
        if (job.mode !== 'home') {
          const j = job;
          end();
          if (j.onFail) j.onFail('I did not catch that. Tap the character to try again.');
          break;
        }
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

  // ------------------------------------------------------------ the character
  // Listening is shown by the character itself: its own listening scene, whose sound waves follow the
  // voice, and its sending scene while the words are read. This loop only eases the loudness.
  function frame(now) {
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    // No loudness for a while means the reports stopped: let it settle.
    if (now - levelAt > 250) target *= 0.9;
    const goal = phase === 'listening' || phase === 'starting' ? target : 0;
    // Rise quickly, fall gently: reads as lively without flicker.
    level += (goal - level) * Math.min(1, dt * (goal > level ? 18 : 6));
    document.documentElement.style.setProperty('--voice', level.toFixed(3));
    if (job && window.RelayPod) window.RelayPod.level(heard ? Math.max(0.25, level) : level);

    if (phase === 'idle' && level < 0.01) {
      level = 0;
      raf = 0;
      document.documentElement.style.setProperty('--voice', '0');
      return;
    }
    raf = requestAnimationFrame(frame);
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
