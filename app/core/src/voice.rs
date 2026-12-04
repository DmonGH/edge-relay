//! Voice: turn what the microphone hears into text, inside the app.
//!
//! The window records the microphone and hands this module plain 16 kHz mono samples. This module
//! decides when the person has started and stopped talking, reports how loud they are (for the
//! listening animation), and turns the recording into text with a speech model that runs on this
//! computer. Nothing is sent anywhere.

use crate::Sink;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Samples per second the speech model wants.
pub const RATE: usize = 16_000;
/// One slice of sound the end-of-speech check looks at: 20 ms.
const FRAME: usize = RATE / 50;

/// Anything that can turn 16 kHz mono sound into text.
pub trait Recognizer: Send + Sync {
    fn transcribe(&self, samples: &[f32]) -> Result<String, String>;
}

// ------------------------------------------------------------------ the model

/// The speech model (whisper.cpp), loaded once and kept.
#[cfg(feature = "whisper")]
pub struct Whisper {
    ctx: whisper_rs::WhisperContext,
    /// How many threads one reading uses.
    pub threads: usize,
}

#[cfg(feature = "whisper")]
impl Whisper {
    pub fn load(file: &Path) -> Result<Self, String> {
        let path = file.to_str().ok_or("The speech model's path is not valid text.")?;
        let ctx = whisper_rs::WhisperContext::new_with_params(path, whisper_rs::WhisperContextParameters::default())
            .map_err(|e| format!("The speech model could not be loaded: {e}"))?;
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
        Ok(Self { ctx, threads })
    }
}

#[cfg(feature = "whisper")]
impl Recognizer for Whisper {
    fn transcribe(&self, samples: &[f32]) -> Result<String, String> {
        use whisper_rs::{FullParams, SamplingStrategy};
        // The model wants at least a second of sound.
        let mut padded;
        let samples = if samples.len() < RATE + RATE / 10 {
            padded = samples.to_vec();
            padded.resize(RATE + RATE / 10, 0.0);
            &padded[..]
        } else {
            samples
        };
        let mut state = self.ctx.create_state().map_err(|e| format!("Speech could not start: {e}"))?;
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_n_threads(self.threads as i32);
        params.set_language(Some("en"));
        params.set_translate(false);
        params.set_no_context(true);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_suppress_blank(true);
        state.full(params, samples).map_err(|e| format!("Speech could not be read: {e}"))?;
        let mut text = String::new();
        for segment in state.as_iter() {
            if let Ok(part) = segment.to_str_lossy() {
                text.push_str(&part);
                text.push(' ');
            }
        }
        Ok(tidy(&text))
    }
}

/// Take out the model's stage directions ("[BLANK_AUDIO]", "(wind blowing)") and spare spaces.
pub fn tidy(text: &str) -> String {
    let mut out = String::new();
    let mut depth = 0usize;
    for c in text.chars() {
        match c {
            '[' | '(' => depth += 1,
            ']' | ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Where the speech model is: the configured file, else the first model in one of the folders.
pub fn find_model(configured: &str, folders: &[PathBuf]) -> Option<PathBuf> {
    if !configured.is_empty() {
        let p = PathBuf::from(configured);
        if p.is_file() {
            return Some(p);
        }
    }
    for folder in folders {
        let Ok(list) = std::fs::read_dir(folder) else { continue };
        let mut found: Vec<PathBuf> = list
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().is_some_and(|x| x == "bin"))
            .collect();
        found.sort();
        if let Some(p) = found.into_iter().next() {
            return Some(p);
        }
    }
    None
}

#[cfg(feature = "whisper")]
fn load_model(file: &Path) -> Result<Arc<dyn Recognizer>, String> {
    Ok(Arc::new(Whisper::load(file)?))
}

#[cfg(not(feature = "whisper"))]
fn load_model(_: &Path) -> Result<Arc<dyn Recognizer>, String> {
    Err("This build of Edge Relay was made without voice.".into())
}

// ------------------------------------------------------------- sound handling

/// Turns whatever the microphone gives (any rate, any number of channels) into 16 kHz mono.
pub struct Feed {
    channels: usize,
    step: f64,
    phase: f64,
    sum: f32,
    count: u32,
}

impl Feed {
    pub fn new(channels: usize, rate: u32) -> Self {
        Self { channels: channels.max(1), step: RATE as f64 / rate.max(1) as f64, phase: 0.0, sum: 0.0, count: 0 }
    }

    /// Add interleaved samples; get back the 16 kHz mono sound they amount to.
    pub fn push(&mut self, input: &[f32]) -> Vec<f32> {
        let mut out = Vec::with_capacity((input.len() / self.channels) as usize * RATE / 44_100 + 8);
        for frame in input.chunks_exact(self.channels) {
            let mono = frame.iter().sum::<f32>() / self.channels as f32;
            if self.step >= 1.0 {
                // Slower microphone than the model wants: repeat samples.
                self.phase += self.step;
                while self.phase >= 1.0 {
                    out.push(mono);
                    self.phase -= 1.0;
                }
            } else {
                // Faster microphone: average the samples that fall into each output sample.
                self.sum += mono;
                self.count += 1;
                self.phase += self.step;
                if self.phase >= 1.0 {
                    out.push(self.sum / self.count as f32);
                    self.phase -= 1.0;
                    self.sum = 0.0;
                    self.count = 0;
                }
            }
        }
        out
    }
}

fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Loudness as a number from 0 to 1 for the animation: quiet room near 0, clear speech around 0.6.
pub fn loudness(samples: &[f32]) -> f32 {
    let db = 20.0 * rms(samples).max(1e-6).log10();
    ((db + 58.0) / 46.0).clamp(0.0, 1.0)
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Verdict {
    /// Keep listening.
    Going,
    /// They spoke and have now been quiet long enough.
    Finished,
    /// Nobody said anything.
    Nothing,
}

/// Decides when someone has started talking and when they are done.
pub struct Endpointer {
    noise: f32,
    /// The quietest the room has been lately, one value per 20 ms, newest last.
    lately: std::collections::VecDeque<f32>,
    /// How loud the voice has been, falling away slowly.
    peak: f32,
    /// Sound that has been going since the microphone opened: how many frames, and the quietest of them.
    /// It is a voice if it later drops away, and a hum if it never does.
    opening: Option<(u32, f32)>,
    run: u32,
    pub heard: bool,
    quiet_ms: u32,
    total_ms: u32,
    rest: Vec<f32>,
}

impl Default for Endpointer {
    fn default() -> Self {
        Self { noise: 0.004, lately: std::collections::VecDeque::new(), peak: 0.0, opening: Some((0, f32::MAX)), run: 0, heard: false, quiet_ms: 0, total_ms: 0, rest: Vec::new() }
    }
}

impl Endpointer {
    /// Quiet after speech that counts as "done".
    pub const QUIET_MS: u32 = 1400;
    /// How long to wait for a first word.
    pub const WAIT_MS: u32 = 10_000;
    /// Longest single recording.
    pub const MAX_MS: u32 = 120_000;

    /// Whether there is anything worth reading when the listening is ended by hand: a voice, or sound that has
    /// been going since the microphone opened and has not yet been told apart from a hum.
    pub fn sounded(&self) -> bool {
        self.heard || matches!(self.opening, Some((n, _)) if n >= 6)
    }

    pub fn push(&mut self, samples: &[f32]) -> Verdict {
        self.rest.extend_from_slice(samples);
        let mut at = 0;
        let mut verdict = Verdict::Going;
        while self.rest.len() - at >= FRAME {
            let level = rms(&self.rest[at..at + FRAME]);
            at += FRAME;
            self.total_ms += 20;
            // A fan, a hum or an open microphone gain can sit above any fixed line for good, and then quiet never
            // comes. So the room's level is also taken from the quietest moments of the last three seconds (speech
            // has gaps, a hum does not), and sound well under the voice's own level counts as quiet too.
            self.lately.push_back(level);
            if self.lately.len() > 150 {
                self.lately.pop_front();
            }
            let floor = self.lately.iter().copied().fold(f32::MAX, f32::min);
            self.peak = (self.peak * 0.998).max(level);
            let over_line = level > (self.noise * 3.0).max(0.012);
            let over_room = over_line && level > floor * 2.5;
            let voiced = over_room && (!self.heard || level > self.peak * 0.18);
            // Someone who is already talking when the microphone opens has no quiet before them to be measured
            // against. That shows when the sound drops away: a hum never does.
            let mut steady = false;
            if let Some((n, low)) = self.opening {
                if over_line && !voiced && level * 2.5 >= low.min(level) {
                    self.opening = Some((n + 1, low.min(level)));
                    steady = true;
                } else {
                    if n >= 6 && level * 2.5 < low {
                        self.heard = true;
                    }
                    self.opening = None;
                }
            }
            if voiced {
                self.run += 1;
                self.quiet_ms = 0;
                if self.run >= 6 {
                    self.heard = true; // 120 ms of sound in a row is a voice, not a click
                }
            } else {
                self.run = 0;
                self.quiet_ms += 20;
                // Follow the room's own hum, slowly, so a noisy room does not count as talking.
                if !steady {
                    self.noise = self.noise * 0.95 + level * 0.05;
                }
            }
            if self.heard && self.quiet_ms >= Self::QUIET_MS {
                verdict = Verdict::Finished;
            } else if !self.heard && self.total_ms >= Self::WAIT_MS {
                verdict = Verdict::Nothing;
            } else if self.total_ms >= Self::MAX_MS {
                verdict = Verdict::Finished;
            }
            if verdict != Verdict::Going {
                break;
            }
        }
        self.rest.drain(..at);
        verdict
    }
}

// ------------------------------------------------------------------ a session

pub enum Control {
    /// Stop listening and read what was said.
    Finish,
    /// Stop and throw the recording away.
    Cancel,
    /// Stop because something went wrong (the microphone could not be opened, say).
    Fail(String),
}

fn say(sink: &Sink, state: &str, extra: serde_json::Value) {
    let mut m = json!({ "type": "voice", "state": state });
    if let (Some(a), Some(b)) = (m.as_object_mut(), extra.as_object()) {
        for (k, v) in b {
            a.insert(k.clone(), v.clone());
        }
    }
    sink(m);
}

/// Listen until the person stops talking (or `control` says so), then report the text.
///
/// Reports through the sink as `{"type":"voice","state":...}`: `listening`, `level` (with `level`
/// 0 to 1, about thirty times a second), `partial` (with `text`, a running guess), `transcribing`,
/// then exactly one of `done` (with `text`), `empty`, `cancelled` or `error` (with `detail`).
/// How long a microphone may send nothing at all before listening gives up.
const NO_SOUND: Duration = Duration::from_secs(4);

pub fn listen(audio: Receiver<Vec<f32>>, control: Receiver<Control>, rec: Arc<dyn Recognizer>, sink: Sink) {
    say(&sink, "listening", json!({}));
    let mut all: Vec<f32> = Vec::new();
    let mut ear = Endpointer::default();
    let mut last_level = Instant::now();
    let mut recent: Vec<f32> = Vec::new();
    let guessing = Arc::new(AtomicBool::new(false));
    let over = Arc::new(AtomicBool::new(false));
    let mut guessed_at = 0usize;
    let mut last_sound = Instant::now();
    let mut peak = 0f32;

    let verdict = loop {
        match control.try_recv() {
            Ok(Control::Cancel) => {
                over.store(true, Ordering::SeqCst);
                return say(&sink, "cancelled", json!({}));
            }
            Ok(Control::Fail(detail)) => {
                over.store(true, Ordering::SeqCst);
                return say(&sink, "error", json!({ "detail": detail }));
            }
            Ok(Control::Finish) => break if ear.sounded() { Verdict::Finished } else { Verdict::Nothing },
            Err(_) => {}
        }
        let chunk = match audio.recv_timeout(Duration::from_millis(20)) {
            Ok(c) => c,
            Err(RecvTimeoutError::Timeout) => {
                // A microphone that opened but sends nothing would otherwise listen for ever.
                if last_sound.elapsed() >= NO_SOUND {
                    over.store(true, Ordering::SeqCst);
                    return say(&sink, "error", json!({ "detail": "The microphone is not sending any sound. Check that it is plugged in and chosen as the input in Windows sound settings." }));
                }
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => {
                if ear.sounded() {
                    break Verdict::Finished;
                }
                over.store(true, Ordering::SeqCst);
                return say(&sink, "error", json!({ "detail": "The microphone stopped." }));
            }
        };
        last_sound = Instant::now();
        peak = chunk.iter().fold(peak, |m, s| m.max(s.abs()));
        all.extend_from_slice(&chunk);
        recent.extend_from_slice(&chunk);
        // Perfect silence is what Windows hands an app it does not let near the microphone.
        if peak == 0.0 && all.len() >= RATE * 2 {
            over.store(true, Ordering::SeqCst);
            return say(&sink, "error", json!({ "detail": "Windows is sending silence instead of the microphone. Turn on Settings, Privacy and security, Microphone, Let desktop apps access your microphone, and check the microphone is not muted." }));
        }
        if last_level.elapsed() >= Duration::from_millis(33) {
            say(&sink, "level", json!({ "level": loudness(&recent), "heard": ear.heard }));
            recent.clear();
            last_level = Instant::now();
        }
        let v = ear.push(&chunk);
        if v != Verdict::Going {
            break v;
        }
        // A running guess, so the words appear while they are being said.
        if ear.heard && all.len() >= guessed_at + RATE && !guessing.swap(true, Ordering::SeqCst) {
            guessed_at = all.len();
            let (snapshot, rec, sink, guessing, over) = (all.clone(), rec.clone(), sink.clone(), guessing.clone(), over.clone());
            std::thread::spawn(move || {
                let text = rec.transcribe(&snapshot).unwrap_or_default();
                if !over.load(Ordering::SeqCst) && !text.is_empty() {
                    say(&sink, "partial", json!({ "text": text }));
                }
                guessing.store(false, Ordering::SeqCst);
            });
        }
    };
    over.store(true, Ordering::SeqCst);
    drop(audio); // lets the microphone go

    if verdict == Verdict::Nothing {
        return say(&sink, "empty", json!({}));
    }
    say(&sink, "transcribing", json!({}));
    match rec.transcribe(&all) {
        Ok(text) if text.is_empty() => say(&sink, "empty", json!({})),
        Ok(text) => say(&sink, "done", json!({ "text": text })),
        Err(detail) => say(&sink, "error", json!({ "detail": detail })),
    }
}

/// Voice for the app: holds the model and at most one listening session.
pub struct Voice {
    sink: Sink,
    model: Mutex<Option<PathBuf>>,
    rec: Arc<Mutex<Option<Arc<dyn Recognizer>>>>,
    live: Arc<Mutex<Option<Sender<Control>>>>,
}

impl Voice {
    pub fn new(sink: Sink) -> Self {
        Self { sink, model: Mutex::new(None), rec: Arc::new(Mutex::new(None)), live: Arc::new(Mutex::new(None)) }
    }

    pub fn set_model(&self, file: Option<PathBuf>) {
        *self.model.lock().unwrap() = file;
    }

    /// Use this recognizer instead of loading the model from a file.
    pub fn set_recognizer(&self, rec: Arc<dyn Recognizer>) {
        *self.rec.lock().unwrap() = Some(rec);
    }

    /// Whether there is a speech model to use.
    pub fn ready(&self) -> bool {
        self.rec.lock().unwrap().is_some() || self.model.lock().unwrap().is_some()
    }

    pub fn listening(&self) -> bool {
        self.live.lock().unwrap().is_some()
    }

    /// Start listening. Send 16 kHz mono sound into the returned channel; it closes when listening ends.
    pub fn begin(&self) -> Result<Sender<Vec<f32>>, String> {
        let mut live = self.live.lock().unwrap();
        if live.is_some() {
            return Err("Already listening.".into());
        }
        let loaded = self.rec.lock().unwrap().clone();
        let model = self.model.lock().unwrap().clone();
        if loaded.is_none() && model.is_none() {
            return Err("The speech model is missing. Reinstall Edge Relay, or set voiceModel in its settings file.".into());
        }
        let (audio_tx, audio_rx) = channel();
        let (control_tx, control_rx) = channel();
        *live = Some(control_tx);
        let (sink, slot) = (self.sink.clone(), self.live.clone());
        // The model is loaded on first use and kept; sound that arrives meanwhile is not lost.
        let kept = self.rec.clone();
        std::thread::spawn(move || {
            let rec: Arc<dyn Recognizer> = match loaded {
                Some(r) => r,
                None => {
                    say(&sink, "loading", json!({}));
                    match load_model(&model.unwrap()) {
                        Ok(r) => {
                            *kept.lock().unwrap() = Some(r.clone());
                            r
                        }
                        Err(detail) => {
                            *slot.lock().unwrap() = None;
                            return say(&sink, "error", json!({ "detail": detail }));
                        }
                    }
                }
            };
            // Free the slot before the last report, so a new session can start straight after it.
            let report: Sink = {
                let (sink, slot) = (sink.clone(), slot.clone());
                Arc::new(move |m: serde_json::Value| {
                    if matches!(m["state"].as_str(), Some("done" | "empty" | "cancelled" | "error")) {
                        *slot.lock().unwrap() = None;
                    }
                    sink(m);
                })
            };
            listen(audio_rx, control_rx, rec, report);
        });
        Ok(audio_tx)
    }

    /// Stop listening now and read what was said so far.
    pub fn finish(&self) {
        if let Some(tx) = self.live.lock().unwrap().as_ref() {
            let _ = tx.send(Control::Finish);
        }
    }

    /// Stop listening and discard the recording.
    pub fn cancel(&self) {
        if let Some(tx) = self.live.lock().unwrap().as_ref() {
            let _ = tx.send(Control::Cancel);
        }
    }

    /// The microphone could not be opened: end the session with that as the reason.
    pub fn fail(&self, detail: &str) {
        if let Some(tx) = self.live.lock().unwrap().as_ref() {
            let _ = tx.send(Control::Fail(detail.to_string()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(ms: usize, loud: f32) -> Vec<f32> {
        (0..RATE * ms / 1000).map(|i| (i as f32 * 0.2).sin() * loud).collect()
    }

    struct Fixed(&'static str);
    impl Recognizer for Fixed {
        fn transcribe(&self, _: &[f32]) -> Result<String, String> {
            Ok(self.0.to_string())
        }
    }

    fn collect() -> (Sink, Arc<Mutex<Vec<serde_json::Value>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        (Arc::new(move |m| s.lock().unwrap().push(m)), seen)
    }

    fn states(seen: &Arc<Mutex<Vec<serde_json::Value>>>) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for m in seen.lock().unwrap().iter() {
            let s = m["state"].as_str().unwrap().to_string();
            if s != "level" && s != "partial" && out.last() != Some(&s) {
                out.push(s);
            }
        }
        out
    }

    fn wait_for_end(seen: &Arc<Mutex<Vec<serde_json::Value>>>) {
        for _ in 0..400 {
            if seen.lock().unwrap().iter().any(|m| matches!(m["state"].as_str(), Some("done" | "empty" | "cancelled" | "error"))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("the session never ended: {:?}", states(seen));
    }

    #[test]
    fn tidy_removes_stage_directions() {
        assert_eq!(tidy(" [BLANK_AUDIO]  Fix the   login test. (keyboard clicking) "), "Fix the login test.");
        assert_eq!(tidy("[MUSIC]"), "");
    }

    #[test]
    fn feed_makes_16k_mono_from_48k_stereo() {
        let mut f = Feed::new(2, 48_000);
        let input: Vec<f32> = (0..48_000 * 2).map(|i| if i % 2 == 0 { 0.5 } else { -0.1 }).collect();
        let out = f.push(&input);
        assert!((out.len() as i64 - RATE as i64).abs() <= 1, "{}", out.len());
        assert!(out.iter().all(|s| (s - 0.2).abs() < 1e-4));
        let up = Feed::new(1, 8_000).push(&[0.3; 8_000]);
        assert!((up.len() as i64 - RATE as i64).abs() <= 1);
    }

    #[test]
    fn endpointer_waits_for_speech_then_for_quiet() {
        let mut e = Endpointer::default();
        assert_eq!(e.push(&tone(500, 0.001)), Verdict::Going);
        assert!(!e.heard);
        assert_eq!(e.push(&tone(800, 0.2)), Verdict::Going);
        assert!(e.heard);
        assert_eq!(e.push(&tone(1000, 0.001)), Verdict::Going); // a pause mid-sentence
        assert_eq!(e.push(&tone(400, 0.2)), Verdict::Going);
        assert_eq!(e.push(&tone(1500, 0.001)), Verdict::Finished);
    }

    #[test]
    fn endpointer_finishes_over_a_steady_hum() {
        // A fan or a hot microphone: well above the fixed line, all the time.
        let mut e = Endpointer::default();
        assert_eq!(e.push(&tone(1500, 0.03)), Verdict::Going);
        assert!(!e.heard, "a hum is not a voice");
        assert_eq!(e.push(&tone(800, 0.2)), Verdict::Going);
        assert!(e.heard);
        assert_eq!(e.push(&tone(600, 0.03)), Verdict::Going);
        assert_eq!(e.push(&tone(500, 0.25)), Verdict::Going);
        assert_eq!(e.push(&tone(1300, 0.03)), Verdict::Going);
        assert_eq!(e.push(&tone(200, 0.03)), Verdict::Finished);
    }

    #[test]
    fn endpointer_gives_up_on_a_silent_room_and_ignores_clicks() {
        let mut e = Endpointer::default();
        assert_eq!(e.push(&tone(60, 0.5)), Verdict::Going); // a click
        assert!(!e.heard);
        assert_eq!(e.push(&tone(10_000, 0.002)), Verdict::Nothing);
    }

    #[test]
    fn loudness_runs_from_quiet_to_loud() {
        assert!(loudness(&tone(100, 0.0005)) < 0.1);
        let speech = loudness(&tone(100, 0.1));
        assert!(speech > 0.4 && speech < 0.9, "{speech}");
        assert_eq!(loudness(&tone(100, 1.5)), 1.0);
    }

    #[test]
    fn a_session_reports_listening_then_the_text() {
        let (sink, seen) = collect();
        let v = Voice::new(sink);
        assert!(!v.ready());
        assert!(v.begin().is_err());
        v.set_recognizer(Arc::new(Fixed("Fix the login test.")));
        let tx = v.begin().unwrap();
        assert!(v.begin().is_err(), "one session at a time");
        std::thread::sleep(Duration::from_millis(50)); // loudness is reported about every 33 ms
        tx.send(tone(600, 0.2)).unwrap();
        tx.send(tone(1500, 0.001)).unwrap();
        wait_for_end(&seen);
        assert_eq!(states(&seen), ["listening", "transcribing", "done"]);
        let all = seen.lock().unwrap();
        assert_eq!(all.last().unwrap()["text"], "Fix the login test.");
        assert!(all.iter().any(|m| m["state"] == "level" && m["level"].as_f64().unwrap() > 0.3));
        drop(all);
        assert!(!v.listening());
        assert!(v.begin().is_ok(), "a new session can start after the last one ended");
    }

    #[test]
    fn finish_cancel_and_fail_end_a_session() {
        let (sink, seen) = collect();
        let v = Voice::new(sink);
        v.set_recognizer(Arc::new(Fixed("hello")));

        let tx = v.begin().unwrap();
        tx.send(tone(600, 0.2)).unwrap();
        std::thread::sleep(Duration::from_millis(80));
        v.finish();
        wait_for_end(&seen);
        assert_eq!(states(&seen), ["listening", "transcribing", "done"]);

        seen.lock().unwrap().clear();
        let _tx = v.begin().unwrap();
        v.finish(); // nothing was said
        wait_for_end(&seen);
        assert_eq!(states(&seen), ["listening", "empty"]);

        seen.lock().unwrap().clear();
        let tx = v.begin().unwrap();
        tx.send(tone(600, 0.2)).unwrap();
        v.cancel();
        wait_for_end(&seen);
        assert_eq!(states(&seen), ["listening", "cancelled"]);

        seen.lock().unwrap().clear();
        let _tx = v.begin().unwrap();
        v.fail("No microphone was found.");
        wait_for_end(&seen);
        assert_eq!(seen.lock().unwrap().last().unwrap()["detail"], "No microphone was found.");
    }

    #[test]
    fn a_microphone_that_stops_still_gives_what_was_said() {
        let (sink, seen) = collect();
        let v = Voice::new(sink);
        v.set_recognizer(Arc::new(Fixed("hello")));
        let tx = v.begin().unwrap();
        tx.send(tone(600, 0.2)).unwrap();
        drop(tx);
        wait_for_end(&seen);
        assert_eq!(states(&seen), ["listening", "transcribing", "done"]);
    }

    #[test]
    fn a_microphone_that_sends_only_silence_is_reported() {
        let (sink, seen) = collect();
        let v = Voice::new(sink);
        v.set_recognizer(Arc::new(Fixed("hello")));
        let tx = v.begin().unwrap();
        for _ in 0..22 {
            tx.send(vec![0.0; RATE / 10]).unwrap();
        }
        wait_for_end(&seen);
        assert_eq!(states(&seen).last().unwrap(), "error");
        assert!(seen.lock().unwrap().last().unwrap()["detail"].as_str().unwrap().contains("silence"));
        assert!(!v.listening());
    }

    #[test]
    fn a_microphone_that_sends_nothing_is_reported() {
        let (sink, seen) = collect();
        let v = Voice::new(sink);
        v.set_recognizer(Arc::new(Fixed("hello")));
        let _tx = v.begin().unwrap();
        let since = Instant::now();
        while states(&seen).last().map(String::as_str) != Some("error") && since.elapsed() < Duration::from_secs(8) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(states(&seen), ["listening", "error"]);
        assert!(since.elapsed() >= Duration::from_secs(3));
        assert!(!v.listening());
    }

    #[test]
    fn find_model_prefers_the_configured_file() {
        let dir = std::env::temp_dir().join(format!("edge-relay-voice-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(find_model("", &[dir.clone()]), None);
        std::fs::write(dir.join("b.bin"), b"x").unwrap();
        std::fs::write(dir.join("a.bin"), b"x").unwrap();
        std::fs::write(dir.join("notes.txt"), b"x").unwrap();
        assert_eq!(find_model("", &[dir.clone()]), Some(dir.join("a.bin")));
        assert_eq!(find_model(dir.join("b.bin").to_str().unwrap(), &[dir.clone()]), Some(dir.join("b.bin")));
        assert_eq!(find_model("/no/such/file.bin", &[dir.clone()]), Some(dir.join("a.bin")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The real model on a real recording. Runs when EDGE_RELAY_TEST_MODEL and EDGE_RELAY_TEST_WAV
    /// point at a model and a 16 kHz mono 16-bit recording, as they do in the GitHub checks.
    #[cfg(feature = "whisper")]
    #[test]
    fn the_real_model_reads_a_real_recording() {
        let (Ok(model), Ok(wav)) = (std::env::var("EDGE_RELAY_TEST_MODEL"), std::env::var("EDGE_RELAY_TEST_WAV")) else {
            eprintln!("no model given, so the real-model check did not run");
            return;
        };
        let bytes = std::fs::read(wav).unwrap();
        let data = bytes.windows(4).position(|w| w == b"data").expect("a wav file") + 8;
        let samples: Vec<f32> = bytes[data..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();

        // Speed matters as much as accuracy: time one pass over the 11 second recording.
        eprintln!("speech library: {}", whisper_rs::print_system_info());
        let mut direct = Whisper::load(Path::new(&model)).unwrap();
        eprintln!("this machine offers {} threads", direct.threads);
        let mut best = Duration::MAX;
        for threads in [direct.threads, 2, 1] {
            direct.threads = threads;
            let began = Instant::now();
            let heard = direct.transcribe(&samples).unwrap();
            let took = began.elapsed();
            eprintln!("one pass over 11 s of speech with {threads} threads took {} ms: {heard}", took.as_millis());
            best = best.min(took);
        }
        assert!(best < Duration::from_secs(15), "reading speech is far too slow: {best:?}");
        drop(direct);

        let (sink, seen) = collect();
        let v = Voice::new(sink);
        v.set_model(Some(PathBuf::from(model)));
        let tx = v.begin().unwrap();
        for chunk in samples.chunks(RATE / 10) {
            tx.send(chunk.to_vec()).unwrap();
        }
        tx.send(vec![0.0; RATE * 2]).unwrap();
        for _ in 0..6000 {
            if seen.lock().unwrap().iter().any(|m| matches!(m["state"].as_str(), Some("done" | "empty" | "error"))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let all = seen.lock().unwrap();
        let last = all.last().unwrap();
        assert_eq!(last["state"], "done", "{last}");
        let text = last["text"].as_str().unwrap().to_lowercase();
        assert!(text.contains("ask not what your country can do for you"), "{text}");
    }
}
