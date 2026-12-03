// The project view of the Windows app: what the project is made of, and a map of which files lean on which.
(function () {
  'use strict';
  const T = window.__TAURI__;
  if (!T || !T.core) return;
  const $ = (id) => document.getElementById(id);
  const PALETTE = ['#d97757', '#6fb1e0', '#3ddc6c', '#e7c14f', '#c58be8', '#5fd0c4', '#ef8fb0', '#a8b06a', '#9aa3b8'];
  const cache = new Map(); // folder -> { at, data }
  let shown = '';
  let graph = null; // { nodes, edges, picked }
  let askHandler = null;

  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const baseName = (p) => String(p).split('/').pop();
  const group = (id) => (id.includes('/') ? id.split('/')[0] : '(top)');

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function facts(d) {
    const box = $('insightFacts');
    box.textContent = '';
    box.append(el('div', 'fact-big', num(d.files) + ' files'), el('div', 'fact-sub', num(d.lines) + ' lines' + (d.cut ? ' (first ' + num(d.files) + ' files read)' : '')));
    // Code first: settings files and notes are not what the project is written in.
    const code = d.languages.filter((l) => l.name !== 'Config' && l.name !== 'Markdown');
    const listed = code.length ? code : d.languages;
    const total = listed.reduce((a, l) => a + l.lines, 0) || 1;
    const langs = el('div', 'fact-langs');
    listed.slice(0, 5).forEach((l, i) => {
      const row = el('div', 'lang');
      const bar = el('i');
      bar.style.width = Math.max(2, Math.round((l.lines / total) * 100)) + '%';
      bar.style.background = PALETTE[i % PALETTE.length];
      row.append(el('span', 'lang-name', l.name), el('span', 'lang-bar'), el('span', 'lang-n', Math.round((l.lines / total) * 100) + '%'));
      row.children[1].append(bar);
      langs.append(row);
    });
    box.append(langs);
    if (d.git) {
      const changed = d.git.changed == null ? '' : d.git.changed ? ' · ' + d.git.changed + ' changed file' + (d.git.changed === 1 ? '' : 's') : ' · nothing changed';
      box.append(el('div', 'fact-head', 'Branch ' + d.git.branch + changed));
      for (const c of (d.git.commits || []).slice(0, 4)) box.append(el('div', 'fact-line', c.what + ' · ' + c.when));
    }
    if (d.largest && d.largest.length) {
      box.append(el('div', 'fact-head', 'Largest files'));
      for (const f of d.largest.slice(0, 3)) box.append(el('div', 'fact-line', f.file + ' · ' + num(f.lines) + ' lines'));
    }
  }

  // ------------------------------------------------------------------ map
  function layout(d, w, h) {
    const groups = [...new Set(d.nodes.map((n) => group(n.id)))];
    const nodes = d.nodes.map((n, i) => {
      const g = groups.indexOf(group(n.id));
      const a = (g / Math.max(1, groups.length)) * Math.PI * 2 + i * 0.37;
      return { ...n, g, x: w / 2 + Math.cos(a) * w * 0.3 + Math.cos(i * 2.4) * 30, y: h / 2 + Math.sin(a) * h * 0.3 + Math.sin(i * 2.4) * 30, vx: 0, vy: 0, r: 4 + Math.min(12, Math.sqrt(n.usedBy) * 3.2) };
    });
    const at = new Map(nodes.map((n) => [n.id, n]));
    const edges = d.edges.map(([a, b]) => [at.get(a), at.get(b)]).filter((e) => e[0] && e[1]);
    const n = nodes.length;
    // Fruchterman and Reingold's spring layout, with sideways distances counted for less on a wide strip.
    const top = h * 0.16; // room for the bar that names the picked file
    const bottom = h * 0.13; // room for labels and the caption
    const stretch = Math.max(1, Math.min(2.4, w / h));
    const k = Math.min(120, 0.8 * Math.sqrt(((w / stretch) * (h - top - bottom)) / Math.max(1, n)));
    for (let step = 0; step < 300; step++) {
      const heat = (h / 8) * (1 - step / 300) + 0.4;
      for (let i = 0; i < n; i++) {
        const p = nodes[i];
        for (let j = i + 1; j < n; j++) {
          const q = nodes[j];
          const dx = (p.x - q.x) / stretch || 0.01;
          const dy = p.y - q.y || 0.01;
          const dist2 = dx * dx + dy * dy;
          const f = (k * k) / dist2;
          p.vx += dx * f;
          p.vy += dy * f;
          q.vx -= dx * f;
          q.vy -= dy * f;
        }
        // a gentle pull to the middle keeps unlinked groups from drifting to the walls
        p.vx += ((w / 2 - p.x) / stretch) * 1.3;
        p.vy += (top + (h - top - bottom) / 2 - p.y) * 1.3;
      }
      for (const [a, b] of edges) {
        const dx = (b.x - a.x) / stretch;
        const dy = b.y - a.y;
        const f = Math.sqrt(dx * dx + dy * dy) / k;
        a.vx += dx * f;
        a.vy += dy * f;
        b.vx -= dx * f;
        b.vy -= dy * f;
      }
      for (const p of nodes) {
        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy) + 0.01;
        const move = Math.min(speed, heat) / speed;
        p.x = Math.max(p.r + 40, Math.min(w - p.r - 40, p.x + p.vx * move * stretch));
        p.y = Math.max(top, Math.min(h - bottom, p.y + p.vy * move));
        p.vx = p.vy = 0;
      }
    }
    return { nodes, edges, groups, picked: null, w, h };
  }

  function paint() {
    const c = $('insightCanvas');
    const g = graph;
    if (!g) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(g.w * dpr);
    c.height = Math.round(g.h * dpr);
    const x = c.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, g.w, g.h);
    const near = g.picked ? new Set([g.picked]) : null;
    if (near) for (const [a, b] of g.edges) if (a === g.picked || b === g.picked) near.add(a).add(b);
    x.lineWidth = 1;
    for (const [a, b] of g.edges) {
      const on = near && (a === g.picked || b === g.picked);
      x.strokeStyle = on ? 'rgba(244,236,228,.75)' : near ? 'rgba(244,236,228,.05)' : 'rgba(244,236,228,.13)';
      x.beginPath();
      x.moveTo(a.x, a.y);
      x.lineTo(b.x, b.y);
      x.stroke();
      if (on) {
        // a dot near the file being used, to show the direction
        const t = 1 - Math.min(0.45, (b.r + 5) / (Math.hypot(b.x - a.x, b.y - a.y) + 1));
        x.fillStyle = '#f4ece4';
        x.beginPath();
        x.arc(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 2.6, 0, 7);
        x.fill();
      }
    }
    const labelled = new Set([...g.nodes].sort((a, b) => b.usedBy + b.uses - (a.usedBy + a.uses)).slice(0, g.nodes.length > 60 ? 12 : 20));
    const fontSize = Math.max(11, Math.round(g.h * 0.03));
    x.font = '600 ' + fontSize + 'px Inter, "Segoe UI", system-ui, sans-serif';
    x.textAlign = 'center';
    for (const n of g.nodes) {
      const dim = near && !near.has(n);
      x.globalAlpha = dim ? 0.22 : 1;
      x.fillStyle = PALETTE[n.g % PALETTE.length];
      x.beginPath();
      x.arc(n.x, n.y, n.r, 0, 7);
      x.fill();
      if (n === g.picked) {
        x.strokeStyle = '#f4ece4';
        x.lineWidth = 2;
        x.stroke();
        x.lineWidth = 1;
      }
      if ((near ? near.has(n) : labelled.has(n)) && !dim) {
        x.fillStyle = 'rgba(244,236,228,.92)';
        x.fillText(baseName(n.id), Math.max(40, Math.min(g.w - 40, n.x)), n.y + n.r + fontSize);
      }
    }
    x.globalAlpha = 1;
  }

  function pick(node) {
    graph.picked = node;
    $('insightPick').hidden = !node;
    if (node) $('insightPickText').textContent = node.id + ' · ' + num(node.lines) + ' lines · uses ' + node.uses + ' · used by ' + node.usedBy;
    paint();
  }

  function render(d) {
    facts(d);
    const map = $('insightCanvas').parentElement;
    const w = map.clientWidth;
    const h = map.clientHeight;
    $('insightPick').hidden = true;
    if (!d.nodes.length) {
      graph = null;
      const c = $('insightCanvas');
      c.width = c.height = 0;
      map.dataset.note = d.files ? 'No links between files were found. The map reads imports in JavaScript, TypeScript, Python, Rust, C, CSS and HTML.' : 'No source files were found in this folder.';
      return;
    }
    map.dataset.note = d.dropped ? 'Showing the ' + d.nodes.length + ' most connected files. Tap one to see its links.' : 'Each dot is a file, bigger when more files use it. Tap one to see its links.';
    graph = layout(d, w, h);
    paint();
  }

  function show(folder) {
    const hit = cache.get(folder);
    if (shown === folder && hit && Date.now() - hit.at < 20000) return;
    shown = folder;
    if (hit) render(hit.data);
    else {
      $('insightFacts').textContent = 'Reading the project…';
      graph = null;
    }
    if (hit && Date.now() - hit.at < 20000) return;
    T.core
      .invoke('project_scan', { folder })
      .then((data) => {
        if (data && data.error) throw data.error;
        cache.set(folder, { at: Date.now(), data });
        if (shown === folder && !$('insight').hidden) render(data);
      })
      .catch((e) => {
        if (shown === folder) $('insightFacts').textContent = String(e && e.message ? e.message : e);
      });
  }

  function attach() {
    $('insightCanvas').addEventListener('click', (e) => {
      if (!graph) return;
      const r = $('insightCanvas').getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * graph.w;
      const py = ((e.clientY - r.top) / r.height) * graph.h;
      let best = null;
      let bestD = 34 * 34; // a finger is not a mouse pointer
      for (const n of graph.nodes) {
        const d = (n.x - px) * (n.x - px) + (n.y - py) * (n.y - py);
        if (d < bestD) {
          bestD = d;
          best = n;
        }
      }
      pick(best === graph.picked ? null : best);
    });
    $('insightAsk').addEventListener('click', () => graph && graph.picked && askHandler && askHandler(graph.picked.id));
    window.addEventListener('resize', () => {
      shown = '';
    });
  }

  let attached = false;
  window.RelayInsight = {
    show: (folder) => {
      if (!attached) {
        attached = true;
        attach();
      }
      // Wait a frame so the panel has its size before the map is laid out.
      requestAnimationFrame(() => show(folder));
    },
    onAsk: (fn) => {
      askHandler = fn;
    },
  };
})();
