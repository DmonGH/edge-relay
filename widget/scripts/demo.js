// Demo mode: plays scripted sessions through the same state logic the bridge uses,
// so the screen can be previewed without Claude Code running.
(function () {
  'use strict';

  const SCRIPTS = [
    {
      id: 'demo-shop',
      cwd: '/work/shop-api',
      model: 'opus',
      steps: [
        [400, { hook_event_name: 'UserPromptSubmit', prompt: 'The checkout tests are flaky. Find out why and fix them.' }],
        [1400, { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'describe\\(.checkout' } }],
        [900, { hook_event_name: 'PostToolUse' }],
        [600, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'test/checkout.spec.ts' } }],
        [1300, { hook_event_name: 'PostToolUse' }],
        [700, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/checkout/session.ts' } }],
        [1500, { hook_event_name: 'PostToolUse' }],
        [500, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test -- checkout --runInBand' } }],
        [2600, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test -- checkout --runInBand' } }],
        [3800, { hook_event_name: 'PostToolUse' }],
        [900, { hook_event_name: 'Stop', last_assistant_message: 'Fixed. The cart session was shared between tests, so I gave each test its own. All 42 checkout tests pass three runs in a row.' }],
        [9000, null],
      ],
    },
    {
      id: 'demo-site',
      cwd: '/work/marketing-site',
      model: 'sonnet',
      steps: [
        [1800, { hook_event_name: 'UserPromptSubmit', prompt: 'Add a pricing page that matches the home page style.' }],
        [1200, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'src/pages/index.astro' } }],
        [1100, { hook_event_name: 'PostToolUse' }],
        [500, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'src/pages/pricing.astro' } }],
        [2400, { hook_event_name: 'PostToolUse' }],
        [600, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm run build' } }],
        [4200, { hook_event_name: 'PostToolUse' }],
        [700, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/components/Nav.astro' } }],
        [1600, { hook_event_name: 'PostToolUse' }],
        [500, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'git push origin pricing-page' } }],
        [3000, { hook_event_name: 'Stop', last_assistant_message: 'The pricing page is in place with three tiers and a link in the nav.' }],
        [8000, null],
      ],
    },
    {
      id: 'demo-infra',
      cwd: '/work/homelab',
      model: 'opus',
      steps: [
        [3200, { hook_event_name: 'UserPromptSubmit', prompt: 'Why is the backup job using so much disk?' }],
        [1000, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'du -sh /mnt/backups/*' } }],
        [2200, { hook_event_name: 'PostToolUse' }],
        [800, { hook_event_name: 'SubagentStart' }],
        [600, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: 'Audit snapshot retention rules' } }],
        [5200, { hook_event_name: 'PostToolUse' }],
        [300, { hook_event_name: 'SubagentStop' }],
        [900, { hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }],
        [9000, { hook_event_name: 'UserPromptSubmit', prompt: 'Keep 14 daily snapshots and drop the rest.' }],
        [1500, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'backups/retention.yaml' } }],
        [1800, { hook_event_name: 'PostToolUse' }],
        [800, { hook_event_name: 'Stop', last_assistant_message: 'Retention is now 14 daily snapshots. The next run should free about 310 GB.' }],
        [7000, null],
      ],
    },
    {
      id: 'demo-notes',
      cwd: '/work/field-notes',
      model: 'haiku',
      steps: [
        [6000, { hook_event_name: 'UserPromptSubmit', prompt: 'Summarise this week into the changelog.' }],
        [1200, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git log --since="1 week ago" --oneline' } }],
        [1500, { hook_event_name: 'PostToolUse' }],
        [700, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'CHANGELOG.md' } }],
        [1700, { hook_event_name: 'PostToolUse' }],
        [600, { hook_event_name: 'Stop', last_assistant_message: 'Added 9 entries under this week in the changelog.' }],
        [14000, null],
      ],
    },
  ];

  function start(onState) {
    const state = new RelayCore.RelayState();
    const timers = new Set();
    let stopped = false;

    state.on('change', () => {
      if (!stopped) onState(state.snapshot());
    });

    function later(ms, fn) {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!stopped) fn();
      }, ms);
      timers.add(t);
    }

    function run(script, index) {
      const step = script.steps[index % script.steps.length];
      const [delay, evt] = step;
      later(delay, () => {
        if (!evt) {
          // End of the loop: clear the card and start over.
          state.dismiss(script.id);
          boot(script, 1200);
          return;
        }
        const full = Object.assign({ session_id: script.id, cwd: script.cwd }, evt);
        const pending = state.apply(full, { hold: evt.hook_event_name === 'PermissionRequest' });
        if (pending && typeof pending.then === 'function') {
          // Wait for a tap. If nobody taps, carry on after a while so the demo keeps moving.
          const id = pending.approvalId;
          later(30000, () => state.decide(id, 'allow'));
          pending.then(() => run(script, index + 1));
        } else {
          run(script, index + 1);
        }
      });
    }

    function boot(script, delay) {
      later(delay, () => {
        state.apply({ hook_event_name: 'SessionStart', session_id: script.id, cwd: script.cwd, model: script.model, source: 'startup' });
        run(script, 0);
      });
    }

    SCRIPTS.forEach((s, i) => boot(s, 150 * i));
    onState(state.snapshot());

    return {
      decide: (id, decision) => state.decide(id, decision),
      dismiss: (id) => state.dismiss(id),
      stop: () => {
        stopped = true;
        timers.forEach(clearTimeout);
        timers.clear();
      },
    };
  }

  window.RelayDemo = { start };
})();
