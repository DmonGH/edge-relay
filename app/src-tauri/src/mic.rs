//! The microphone: records from the default input and hands the sound on as 16 kHz mono.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};
use edge_relay_core::voice::Feed;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Longest the microphone is held open, whatever else happens.
const LIMIT: Duration = Duration::from_secs(130);

fn stream<T>(device: &cpal::Device, config: cpal::StreamConfig, tx: Sender<Vec<f32>>, alive: Arc<AtomicBool>) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let mut feed = Feed::new(config.channels as usize, config.sample_rate);
    let (on_data, on_error) = (alive.clone(), alive);
    device.build_input_stream(
        config,
        move |data: &[T], _: &_| {
            let floats: Vec<f32> = data.iter().map(|s| f32::from_sample(*s)).collect();
            let sound = feed.push(&floats);
            // Nobody listening any more means the session is over: let the microphone go.
            if !sound.is_empty() && tx.send(sound).is_err() {
                on_data.store(false, Ordering::SeqCst);
            }
        },
        move |_| on_error.store(false, Ordering::SeqCst),
        None,
    )
}

/// Start recording into `tx`. Recording stops by itself once the other end of `tx` is dropped.
pub fn open(tx: Sender<Vec<f32>>) -> Result<(), String> {
    let (ready_tx, ready_rx) = channel::<Result<(), String>>();
    // The stream has to live and die on one thread, so it gets its own.
    std::thread::spawn(move || {
        let alive = Arc::new(AtomicBool::new(true));
        let made = (|| {
            let device = cpal::default_host()
                .default_input_device()
                .ok_or("No microphone was found. Plug one in, or pick one in Windows sound settings.")?;
            let config = device.default_input_config().map_err(|e| format!("The microphone could not be read: {e}"))?;
            let format = config.sample_format();
            let config: cpal::StreamConfig = config.into();
            let built = match format {
                SampleFormat::F32 => stream::<f32>(&device, config, tx, alive.clone()),
                SampleFormat::I16 => stream::<i16>(&device, config, tx, alive.clone()),
                SampleFormat::U16 => stream::<u16>(&device, config, tx, alive.clone()),
                SampleFormat::I32 => stream::<i32>(&device, config, tx, alive.clone()),
                SampleFormat::I8 => stream::<i8>(&device, config, tx, alive.clone()),
                SampleFormat::U8 => stream::<u8>(&device, config, tx, alive.clone()),
                other => return Err(format!("The microphone uses a sound format this app cannot read ({other}).")),
            };
            let stream = built.map_err(|e| {
                format!("The microphone could not be opened: {e}. Check that Windows lets desktop apps use the microphone (Settings, Privacy and security, Microphone).")
            })?;
            stream.play().map_err(|e| format!("The microphone could not be started: {e}"))?;
            Ok(stream)
        })();
        let stream = match made {
            Ok(s) => {
                let _ = ready_tx.send(Ok(()));
                s
            }
            Err(e) => return void(ready_tx.send(Err(e))),
        };
        let since = Instant::now();
        while alive.load(Ordering::SeqCst) && since.elapsed() < LIMIT {
            std::thread::sleep(Duration::from_millis(40));
        }
        drop(stream);
    });
    ready_rx.recv_timeout(Duration::from_secs(8)).unwrap_or_else(|_| Err("The microphone did not answer.".into()))
}

fn void<T>(_: T) {}
