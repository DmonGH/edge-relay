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

## Set up

Needs Node 18 or newer.

```bash
npm start                 # start the bridge; it prints a pairing code
npm run hooks:install     # add the hooks to ~/.claude/settings.json (keeps a backup)
```

Start a new Claude Code session after installing the hooks. `npm run hooks:uninstall`
removes them and leaves your other hooks alone.

Then put the screen on the Edge, one of two ways:

1. **iCUE widget** (Windows, iCUE 5.54 or newer): run `npm run widget:package`, import the
   `.icuewidget` file in iCUE, add it to the Edge, and enter the pairing code in the
   widget's settings.
2. **Browser page** (any OS): open `http://localhost:4517/` on the Edge, full screen. iCUE's
   built-in iFrame widget can point at the same address. No pairing code is needed,
   because the page comes from the bridge itself.

Add `?demo` to the address, or turn on Demo mode in the widget settings, to see scripted
sessions without Claude Code running.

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
