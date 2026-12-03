# Edge Relay

A touch command deck for Claude Code on the Corsair Xeneon Edge. Every Claude Code
session on your computer shows up as a card on the strip. You can see at a glance which
ones are working, which finished, and which need you, and you can allow or deny a
permission request with a tap.

![Edge Relay on a 2536x696 slot](docs/preview.png)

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
- **Screen** (`widget/`): plain HTML, CSS and JavaScript. It is packaged as an iCUE widget
  for the Xeneon Edge, and the bridge also serves it at `http://localhost:4517/` so it
  runs in any browser window.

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

- Swipe sideways to move between sessions. Sessions that need you move to the front.
- Tap a card for the full view: what you asked, the latest reply, and recent activity.
- On a permission request: **Allow**, **Deny**, or **Ask in terminal** to hand it back.
- Tap the cross on a finished card to clear it.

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
- touch UI with swipe carousel, detail view, approval buttons, demo mode
- passes `icuewidget validate`

Not yet tested, because it needs the real hardware and a real session:

- import into iCUE and touch input on the Edge itself
- a live Claude Code session. The hook payloads follow the published hooks reference.
  Whether the terminal shows its own prompt while the bridge holds a request is unverified.

## Roadmap

1. Verify on the device with a real Claude Code session and fix what turns up.
2. Send work from the screen: quick prompts and voice, started as headless Claude Code runs.
3. More agents (Codex and others) and sessions on other machines.

## Credits

The idea of a desk screen for coding agents was inspired by
[Autonomous Harness](https://github.com/autonomous-ai/autonomous-harness) (MIT). Edge Relay
is an independent project with its own design and code, and is not affiliated with
Autonomous or Corsair.

## License

MIT
