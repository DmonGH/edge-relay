// Session state built from Claude Code hook events. Pure logic, no I/O.
// Shared by the bridge (Node) and by the widget's demo mode (browser).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RelayCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const FEED_LIMIT = 40;
const TEXT_LIMIT = 600;
const ENDED_LINGER_MS = 20000;
const STALE_MS = 12 * 60 * 60 * 1000;

function clip(value, max = TEXT_LIMIT) {
  if (value == null) return '';
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function baseName(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || String(p);
}

/** Turn a tool call into a short label and a one-line detail a person can read at a glance. */
function describeTool(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const tool = String(name || 'Tool');
  if (tool.startsWith('mcp__')) {
    const [, server, ...rest] = tool.split('__');
    return { label: server || 'MCP', detail: clip(rest.join('__') || tool, 200), verb: 'Wants to call' };
  }
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return { label: tool, detail: clip(i.command, 400), verb: 'Wants to run', mono: true };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { label: 'Edit', detail: clip(i.file_path || i.notebook_path, 300), verb: 'Wants to edit' };
    case 'Write':
      return { label: 'Write', detail: clip(i.file_path, 300), verb: 'Wants to write' };
    case 'Read':
      return { label: 'Read', detail: clip(i.file_path, 300), verb: 'Wants to read' };
    case 'Grep':
    case 'Glob':
      return { label: 'Search', detail: clip(i.pattern, 200), verb: 'Wants to search' };
    case 'WebFetch':
      return { label: 'Fetch', detail: clip(i.url, 300), verb: 'Wants to fetch' };
    case 'WebSearch':
      return { label: 'Web search', detail: clip(i.query, 200), verb: 'Wants to search for' };
    case 'Agent':
    case 'Task':
      return { label: 'Subagent', detail: clip(i.description || i.prompt, 200), verb: 'Wants to start' };
    default:
      return { label: tool, detail: clip(i.description || i.command || i.file_path || '', 200), verb: 'Wants to use' };
  }
}

let counter = 0;
function weakId() {
  counter += 1;
  return 'a' + Date.now().toString(36) + counter.toString(36) + Math.random().toString(36).slice(2, 10);
}

class RelayState {
  constructor({ now = () => Date.now(), newId = weakId } = {}) {
    this.now = now;
    this.newId = newId;
    this.listeners = [];
    this.sessions = new Map();
    this.approvals = new Map(); // approvalId -> { sessionId, resolve }
  }

  on(_name, fn) {
    this.listeners.push(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  _session(evt) {
    const id = String(evt.session_id || 'unknown');
    let s = this.sessions.get(id);
    if (!s) {
      const t = this.now();
      s = {
        id,
        title: '',
        project: baseName(evt.cwd) || 'Session',
        cwd: evt.cwd || '',
        machine: '',
        model: '',
        status: 'idle',
        statusSince: t,
        startedAt: t,
        updatedAt: t,
        lastPrompt: '',
        lastMessage: '',
        currentTool: null,
        toolCount: 0,
        subagents: 0,
        approval: null,
        feed: [],
      };
      this.sessions.set(id, s);
    }
    if (evt.cwd) {
      s.cwd = evt.cwd;
      s.project = baseName(evt.cwd) || s.project;
    }
    if (evt.machine_name) s.machine = String(evt.machine_name);
    s.updatedAt = this.now();
    return s;
  }

  _setStatus(s, status) {
    if (s.status !== status) {
      s.status = status;
      s.statusSince = this.now();
    }
  }

  _feed(s, kind, text, extra) {
    s.feed.push({ t: this.now(), kind, text: clip(text, 240), ...extra });
    if (s.feed.length > FEED_LIMIT) s.feed.splice(0, s.feed.length - FEED_LIMIT);
  }

  _clearApproval(s, outcome) {
    if (!s.approval) return;
    const entry = this.approvals.get(s.approval.id);
    this.approvals.delete(s.approval.id);
    s.approval = null;
    if (entry && entry.resolve) entry.resolve(outcome || null);
  }

  /**
   * Apply one hook event. For PermissionRequest with `hold: true`, returns a
   * promise that settles with 'allow' | 'deny' | null (null = let the terminal ask).
   */
  apply(evt, { hold = false } = {}) {
    if (!evt || typeof evt !== 'object') return null;
    const name = evt.hook_event_name;
    const s = this._session(evt);
    let pending = null;

    switch (name) {
      case 'SessionStart':
        if (evt.model) s.model = String(evt.model);
        if (evt.session_title) s.title = clip(evt.session_title, 80);
        if (evt.source === 'startup' || evt.source === 'clear') this._setStatus(s, 'idle');
        this._feed(s, 'info', evt.source === 'resume' ? 'Session resumed' : 'Session started');
        break;

      case 'UserPromptSubmit':
        this._clearApproval(s);
        s.lastPrompt = clip(evt.prompt);
        s.currentTool = null;
        this._setStatus(s, 'working');
        this._feed(s, 'prompt', evt.prompt);
        break;

      case 'PreToolUse': {
        const d = describeTool(evt.tool_name, evt.tool_input);
        // A tool starting means any earlier question was answered somewhere.
        if (s.approval && s.approval.inTerminal) this._clearApproval(s);
        s.currentTool = { label: d.label, detail: d.detail };
        if (s.status !== 'waiting') this._setStatus(s, 'working');
        this._feed(s, 'tool', d.detail ? `${d.label}  ${d.detail}` : d.label);
        break;
      }

      case 'PostToolUse':
        s.toolCount += 1;
        s.currentTool = null;
        if (s.status === 'waiting' && !(s.approval && !s.approval.inTerminal)) this._clearApproval(s);
        if (s.status !== 'waiting' || !s.approval) this._setStatus(s, 'working');
        break;

      case 'PostToolUseFailure': {
        const d = describeTool(evt.tool_name, evt.tool_input);
        s.currentTool = null;
        this._feed(s, 'error', `${d.label} failed`);
        if (s.status !== 'waiting' || !s.approval) this._setStatus(s, 'working');
        break;
      }

      case 'PermissionRequest': {
        this._clearApproval(s);
        const d = describeTool(evt.tool_name, evt.tool_input);
        const id = this.newId();
        s.approval = {
          id,
          tool: d.label,
          verb: d.verb,
          detail: d.detail,
          mono: !!d.mono,
          inTerminal: !hold,
          askedAt: this.now(),
        };
        this._setStatus(s, 'waiting');
        this._feed(s, 'ask', `${d.verb.replace(/^Wants to /, 'Asked to ')} ${d.detail || d.label}`);
        if (hold) {
          pending = new Promise((resolve) => {
            this.approvals.set(id, { sessionId: s.id, resolve });
          });
          pending.approvalId = id;
        }
        break;
      }

      case 'Notification': {
        const type = evt.notification_type || '';
        if (type === 'permission_prompt') {
          if (!s.approval) {
            s.approval = {
              id: this.newId(),
              tool: '',
              verb: '',
              detail: clip(evt.message, 300),
              mono: false,
              inTerminal: true,
              askedAt: this.now(),
            };
          }
          this._setStatus(s, 'waiting');
        } else if (type === 'idle_prompt' || type === 'agent_needs_input' || type === 'elicitation_dialog') {
          this._setStatus(s, 'attention');
          this._feed(s, 'info', evt.message || 'Waiting for your input');
        } else if (evt.message) {
          this._feed(s, 'info', evt.message);
        }
        break;
      }

      case 'Stop':
        this._clearApproval(s);
        s.currentTool = null;
        s.subagents = 0;
        if (evt.last_assistant_message) s.lastMessage = clip(evt.last_assistant_message);
        this._setStatus(s, 'done');
        this._feed(s, 'done', s.lastMessage || 'Finished');
        break;

      case 'SubagentStart':
        s.subagents += 1;
        break;

      case 'SubagentStop':
        s.subagents = Math.max(0, s.subagents - 1);
        break;

      case 'SessionEnd':
        this._clearApproval(s);
        s.currentTool = null;
        s.endedAt = this.now();
        this._setStatus(s, 'ended');
        break;

      default:
        break;
    }

    this.emit('change');
    return pending;
  }

  /** Resolve a held approval from the touch screen. decision: allow | deny | terminal */
  decide(approvalId, decision) {
    const entry = this.approvals.get(approvalId);
    if (!entry) return false;
    const s = this.sessions.get(entry.sessionId);
    this.approvals.delete(approvalId);
    if (s && s.approval && s.approval.id === approvalId) {
      if (decision === 'terminal') {
        s.approval.inTerminal = true;
      } else {
        s.approval = null;
        this._setStatus(s, 'working');
        this._feed(s, decision === 'allow' ? 'allow' : 'deny', decision === 'allow' ? 'Allowed from the Edge' : 'Denied from the Edge');
      }
    }
    entry.resolve(decision === 'terminal' ? null : decision);
    this.emit('change');
    return true;
  }

  /** The hook request went away before anyone answered (answered or cancelled elsewhere). */
  abandon(approvalId) {
    const entry = this.approvals.get(approvalId);
    if (!entry) return;
    this.approvals.delete(approvalId);
    const s = this.sessions.get(entry.sessionId);
    if (s && s.approval && s.approval.id === approvalId) {
      s.approval = null;
      this._setStatus(s, 'working');
    }
    entry.resolve(null);
    this.emit('change');
  }

  /** Hand every held approval back to the terminal (for example when the last screen disconnects). */
  releaseAll() {
    for (const id of [...this.approvals.keys()]) this.decide(id, 'terminal');
  }

  dismiss(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this._clearApproval(s);
    this.sessions.delete(sessionId);
    this.emit('change');
    return true;
  }

  prune() {
    const t = this.now();
    let changed = false;
    for (const [id, s] of this.sessions) {
      const gone = s.status === 'ended' && t - (s.endedAt || t) > ENDED_LINGER_MS;
      const stale = t - s.updatedAt > STALE_MS;
      if (gone || stale) {
        this._clearApproval(s);
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit('change');
  }

  snapshot() {
    return {
      serverTime: this.now(),
      sessions: [...this.sessions.values()].map((s) => ({
        ...s,
        feed: s.feed.slice(-12),
      })),
    };
  }
}

return { RelayState, describeTool, clip };
});
