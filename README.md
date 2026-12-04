# Edge Relay

Claude Code on the Corsair Xeneon Edge. Every Claude Code session on your computer shows
up on the strip as an animated pet that acts out what the session is doing. You can see
at a glance which sessions are working, which finished, and which need you, and you can
allow or deny a permission request with a tap.

![Edge Relay on the Xeneon Edge](docs/preview.png)

The screen in the middle is the 720x720 face from
[Autonomous Harness](https://github.com/autonomous-ai/autonomous-harness)'s Harness Pro
device, compiled to WebAssembly and fed with your Claude Code sessions. Its background
runs out to both edges of the strip. See [Credits](#credits).

## The Windows app

The app is the easiest way to run Edge Relay. It is one program with the bridge built in, so there is nothing to start by hand.

1. Download `Edge-Relay-setup.exe` from the [latest release](https://github.com/DmonGH/edge-relay/releases/latest) and run it. Windows may warn that the installer is unsigned; choose **More info**, then **Run anyway**.
2. Open **Edge Relay**. It fills the Xeneon Edge if one is connected (any other screen can be picked in its settings), and on first run it connects Claude Code and sets itself to start with Windows. Both can be turned off in the settings, the button in the bottom right corner.
3. Start Claude Code in any project and send it a message. The session appears on the screen.

The app keeps itself up to date. Shortly after it starts, and every few hours after that, it looks at the latest release on GitHub. A newer version is downloaded, checked against the signature the app was built to trust, installed, and the app starts again, all while no conversation is running and nothing is waiting for an answer. The settings show the state, have **Check now**, and can turn automatic updates off, in which case a new version waits there for **Update now**.

What it changes on your computer: it adds its hook entries to `%USERPROFILE%\.claude\settings.json` (a copy of the file is kept beside it first, and **Disconnect** in the settings takes the entries out again), keeps its own settings in `%USERPROFILE%\.edge-relay`, and adds a start-up entry for itself.

On the screen:

- **Home** is the resting character. **Tap it and talk.** Light runs out across the screen and moves with your voice, your words appear under the character as you say them, and when you stop talking they are sent to Claude as a new conversation. Tap the character again to finish sooner, or **Cancel** to throw it away. **Type** opens the text box instead. The app starts Claude Code itself in the project folder shown under the character (tap the folder to change it). No terminal is needed. Claude Code has to be installed and signed in on the computer.
- **Voice runs on your computer.** The app records the microphone itself and reads the words with a speech model installed with it ([whisper.cpp](https://github.com/ggml-org/whisper.cpp), English, about 57 MB). No Windows voice window opens and no sound leaves the PC. Windows has to allow desktop apps to use the microphone (Settings, Privacy and security, Microphone).
- In a conversation, **tap the character** beside it to talk. It listens, stops by itself when you stop talking, and sends what you said. Tap it again to stop early.
- The chip beside the message box sets **how much Claude may do without asking**: Ask first, Accept edits, Plan or Auto. It can be changed at any point in a conversation, and a new conversation starts in the one you last picked.
- **A conversation** shows the whole reply as it is written, every command and file Claude touches (tap a row for its output), and **Allow** / **Deny** when it asks for permission. **Stop** halts a reply, **End** closes the conversation, **Back** returns to all sessions.
- **Project** (in a conversation) shows what the project is made of: its size, languages, branch and recent changes, and a map of which files use which. The map reads imports in JavaScript, TypeScript, Python, Rust, C, CSS and HTML. Tap a file to see its links, then **Ask Claude about it**.
- Sessions you start in a terminal still appear beside the others. Tap one to read its last reply; they are answered in their terminal.
- With more sessions than fit, swipe sideways.

Optional entries in `%USERPROFILE%\.edge-relay\config.json`: `"claudePath"` if Claude Code is somewhere the app does not look, and `"claudeArgs"`, a list of extra arguments for every session the app starts, for example `["--model", "opus"]`, and `"voiceModel"`, the path of a different whisper.cpp speech model (a larger one hears more accurately and takes longer).

If you used the bridge from the command line before (`npm start`), close it before opening the app: both listen on port 4517.

To build it yourself you need Rust and Node on Windows: `cd app`, then `npx @tauri-apps/cli@2 build`. The code is in `app/core` (the hook server and settings, with tests: `cargo test -p edge-relay-core`) and `app/src-tauri` (the window). The page it shows is `widget/`, shared with the iCUE widget below.

## How it works

```
Claude Code  --hooks (HTTP)-->  bridge on 127.0.0.1:4517  --live events-->  screen on the Edge
                                        ^                                        |
                                        +------------- allow / deny -------------+
```

- **Bridge** (`bridge/`): a small Node program with no dependencies. Claude Code posts its
  hook events to it. When a permission request arrives and a screen is connected, the
  bridge holds the request until you tap Allow or Deny, or for 90 seconds, then hands the
  question back to the terminal. With no screen connected it never holds anything.
- **Screen** (`widget/`): a web page. It is packaged as an iCUE widget for the Xeneon
  Edge, and the bridge also serves it at `http://localhost:4517/` so it runs in any
  browser window. `index.html` is the pet screen. `cards.html` is an alternative
  screen of our own design that shows every session side by side as cards.
- **Pet screen build** (`pod/`): `pod/build.sh` fetches the Harness Pro firmware at a
  pinned commit and compiles its screen code to WebAssembly with plain clang. The built
  module is committed as `widget/pod/pod.wasm.js`, so you only need this to rebuild.

Nothing leaves your computer. The bridge listens on 127.0.0.1 only.

## Set up on Windows

You need [Node.js](https://nodejs.org/) 18 or newer, iCUE 5.54 or newer, and Claude Code.
Run these in PowerShell from the folder you cloned this repository into.

1. **Start the bridge.** It prints a pairing code.

   ```powershell
   npm start
   ```

2. **Connect Claude Code.** In a second PowerShell window:

   ```powershell
   npm run hooks:install
   ```

   This adds hook entries to `%USERPROFILE%\.claude\settings.json` and keeps a backup next
   to it. Start a new Claude Code session afterwards. `npm run hooks:uninstall` removes them
   and leaves your other hooks alone.

3. **Put the screen on the Edge.** Either:

   - **iCUE widget:** build the package with `npm run widget:package`, import the resulting
     `edge-relay.icuewidget` in iCUE, add it to the Edge at the widest
     size, and type the pairing code into the widget's settings. `npm run code` prints
     the code again.
   - **Browser page:** open `http://localhost:4517/` in a browser window on the Edge and
     press F11. iCUE's built-in iFrame widget can point at the same address. No pairing
     code is needed this way, because the page comes from the bridge itself.

4. **Optional: start the bridge when you sign in.**

   ```powershell
   npm run autostart
   ```

   `node bridge/cli.js no-autostart` undoes it.

Add `?demo` to the address, or turn on Demo mode in the widget settings, to see scripted
sessions without Claude Code running.

## Sessions on your other machines

Hooks fire on whichever machine Claude Code runs on, so a Mac, a Linux box, or a server
you SSH into can each report to the bridge on the PC with the Edge.

1. On the PC, start the bridge with network access. The choice is remembered, and the
   bridge prints the exact command for step 2.

   ```powershell
   node bridge/cli.js start --lan
   ```

   Windows may ask whether to allow Node.js through the firewall. Allow it for private
   networks.

2. On each other machine, clone this repository (Node 18 or newer is enough) and run:

   ```bash
   node bridge/cli.js install-hooks --host=<the PC's address> --code=<the pairing code>
   ```

Each session shows the name of the machine it runs on. Between networks, use a private
network such as Tailscale and give the PC's Tailscale address as the host.

With network access on, anything on your network that has the pairing code can report
sessions and answer permission requests, and the code travels unencrypted. Use it on
networks you trust. `node bridge/cli.js start --no-lan` turns it off again.

**If you run Claude Code inside WSL:** run the bridge and `hooks:install` inside WSL too,
so the hooks and the bridge share one `localhost`. Windows reaches a WSL service on
`localhost` by default, so the screen still connects.

macOS and Linux work the same way with the browser page. Corsair's widget format is
Windows only.

## Using it

The pet screen works like the device it comes from:

- Home shows how many sessions there are and how many are working. Tap the card to go in.
- In a session's room, the pet acts out the work and a bubble says what it is doing.
  Swipe sideways for the next session. Swipe up from the bottom to go Home.
- When a session finishes, its reply shows as a recap and a notice slides in.
- On a permission request the pet asks, and **Allow**, **Deny** and **Ask in terminal**
  appear beside the face.

Voice input from the original device is not available here, because it depends on
Autonomous's own service.

## Security

- The bridge refuses any request that does not come from its own page or carry the
  pairing code, and locks out for a minute after ten wrong codes.
- Approval ids are random and single use.
- The pairing code lives in `~/.edge-relay/config.json` and in your Claude Code hook
  settings. Treat it like a password: anything that has it can approve tool calls.

## Development

```bash
npm test                  # bridge tests
npm run widget:validate   # Corsair's widget validator
```

### Publishing an update

Every change that lands on `main` with a new app version is published by the **Windows app** workflow. To publish from another branch, open **Actions > Windows app > Run workflow** on GitHub, pick the branch, tick **Publish this version as an update** and run it. The workflow builds the installer, signs it and publishes it as a GitHub release named after the app's version (in `app/src-tauri/tauri.conf.json` and both `Cargo.toml` files), with a `latest.json` beside it. A tag of the form `v1.2.3` on a commit with that version does the same. A version can be published once. Installed copies read that file and update themselves.

Signing needs the repository secret `TAURI_SIGNING_PRIVATE_KEY` (**Settings > Secrets and variables > Actions**), and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the key has a password. The matching public key is in `tauri.conf.json` under `plugins.updater.pubkey`. The app only installs updates signed with that key, so a lost key means every copy has to be reinstalled by hand once with a new one: `npx @tauri-apps/cli signer generate` makes a new pair. Builds without the secret still produce an installer, only without the update signature.

`widget/scripts/core.js` holds the session logic. The bridge and the widget's demo mode
both use it, so the demo behaves like the real thing.

## Status

Working and tested in a browser at every Xeneon Edge slot size:

- bridge, hooks installer, pairing, hold and release of permission requests
- pet screen fed by live hook events, with taps, swipes and approval buttons
- card screen with swipe carousel, detail view and approval buttons
- demo mode, and `icuewidget validate` passes

Not yet tested, because it needs the real hardware and a real session:

- import into iCUE and touch input on the Edge itself
- a live Claude Code session. The hook payloads follow the published hooks reference.
  Whether the terminal shows its own prompt while the bridge holds a request is unverified.

## Roadmap

1. Verify on the device with a real Claude Code session and fix what turns up.
2. Send work from the screen: quick prompts and voice, started as headless Claude Code runs.
3. More agents (Codex and others) and sessions on other machines.

## Credits

The pet screen is the "Pod" interface of the Harness Pro firmware from
[Autonomous Harness](https://github.com/autonomous-ai/autonomous-harness), copyright
Autonomous, Inc., used under the MIT license. Its code, pet artwork and layout are
theirs. `widget/pod/` holds their license and the licenses of the fonts baked into the
build (Inter, JetBrains Mono, Liberation Sans). What this project adds is the build for
the web, the bridge to Claude Code hooks, the approval buttons, and the card screen.

Edge Relay is an independent personal project. It is not affiliated with or endorsed by
Autonomous, Anthropic or Corsair.

## License

MIT
