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
    let on_data = alive;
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
        // A hiccup is not the end: if sound really stops, the listener notices and says so.
        move |_| {},
        None,
    )
}

/// Open one device: with the format it prefers, or failing that the first one it offers.
fn open_device(device: &cpal::Device, tx: Sender<Vec<f32>>, alive: Arc<AtomicBool>) -> Result<cpal::Stream, String> {
    let config = match device.default_input_config() {
        Ok(c) => c,
        Err(first) => device
            .supported_input_configs()
            .ok()
            .and_then(|mut list| list.next())
            .map(|c| c.with_max_sample_rate())
            .ok_or_else(|| format!("The microphone could not be read: {first}"))?,
    };
    let format = config.sample_format();
    let config: cpal::StreamConfig = config.into();
    let built = match format {
        SampleFormat::F32 => stream::<f32>(device, config, tx, alive),
        SampleFormat::I16 => stream::<i16>(device, config, tx, alive),
        SampleFormat::U16 => stream::<u16>(device, config, tx, alive),
        SampleFormat::I32 => stream::<i32>(device, config, tx, alive),
        SampleFormat::I8 => stream::<i8>(device, config, tx, alive),
        SampleFormat::U8 => stream::<u8>(device, config, tx, alive),
        other => return Err(format!("The microphone uses a sound format this app cannot read ({other}).")),
    };
    let stream = built.map_err(|e| {
        format!("The microphone could not be opened: {e}. Check that Windows lets desktop apps use the microphone (Settings, Privacy and security, Microphone).")
    })?;
    stream.play().map_err(|e| format!("The microphone could not be started: {e}"))?;
    Ok(stream)
}

/// Start recording into `tx`. Recording stops by itself once the other end of `tx` is dropped.
pub fn open(tx: Sender<Vec<f32>>) -> Result<(), String> {
    let (ready_tx, ready_rx) = channel::<Result<(), String>>();
    // The stream has to live and die on one thread, so it gets its own.
    std::thread::spawn(move || {
        let alive = Arc::new(AtomicBool::new(true));
        let made = (|| {
            let host = cpal::default_host();
            // The default input first, then any other input: a default that will not open
            // should not mean no voice when another microphone is there.
            let mut devices: Vec<cpal::Device> = host.default_input_device().into_iter().collect();
            if let Ok(others) = host.input_devices() {
                devices.extend(others);
            }
            let mut first_error: Option<String> = None;
            for device in &devices {
                match open_device(device, tx.clone(), alive.clone()) {
                    Ok(stream) => return Ok(stream),
                    Err(e) => first_error = first_error.or(Some(e)),
                }
            }
            Err(first_error.unwrap_or_else(|| "No microphone was found. Plug one in, or pick one in Windows sound settings.".into()))
        })();
        drop(tx);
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
