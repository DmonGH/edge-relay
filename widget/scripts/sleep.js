// The home character asleep: Autonomous's own character art, cut into its parts and moved by hand so it
// breathes on every display frame instead of stepping between a few drawn poses.
//
// The art is one resting pose taken from the character player (pw_sprite). It is split into legs, body and
// two arms by its own shape, its eyes are closed, and then: the chest fills and empties on a slow breath
// (quick in, slower out, a pause), the legs give a little under it, the arms ride on the body, and three
// Z's leave on each breath out, drifting up and away.
(function () {
  'use strict';

  const SIZE = 720; // the face's own grid
  const UP = 4; // the art is enlarged with hard edges first, so moving it by part of a pixel stays crisp
  const BREATH_MS = 4400;
  const Z_LIFE_MS = 3600;
  // A chunky Z on a 5 x 5 grid, to sit with the character's blocks.
  const Z_CELLS = [[0, 0, 5, 1], [3, 1, 1, 1], [2, 2, 1, 1], [1, 3, 1, 1], [0, 4, 5, 1]];

  const ease = (x) => 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, x)));

  /** How full the chest is, 0 to 1, at a point in the breath: in over 36%, held briefly, out over 46%, then rest. */
  function breath(phase) {
    if (phase < 0.36) return ease(phase / 0.36);
    if (phase < 0.42) return 1;
    if (phase < 0.88) return 1 - ease((phase - 0.42) / 0.46);
    return 0;
  }

  function cut(source, x, y, w, h) {
    const c = document.createElement('canvas');
    c.width = w * UP;
    c.height = h * UP;
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(source, x, y, w, h, 0, 0, w * UP, h * UP);
    return { image: c, x, y, w, h };
  }

  /**
   * Build the sleeper from a face's engine. Returns null if the art is not the shape expected (a different
   * character, say), and home then keeps the engine's own resting pose.
   */
  function make(wasm) {
    wasm.pw_sprite(0, 0);
    const data = new Uint8ClampedArray(wasm.memory.buffer, wasm.pw_pixels(), SIZE * SIZE * 4).slice();
    const at = (x, y) => (y * SIZE + x) * 4;
    const bg = [data[0], data[1], data[2]];
    const ink = (x, y) => {
      const i = at(x, y);
      return data[i] !== bg[0] || data[i + 1] !== bg[1] || data[i + 2] !== bg[2];
    };
    // The art has a faint outline almost the room's colour. It is not part of the character's shape.
    const strong = (x, y) => {
      const i = at(x, y);
      return Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 20;
    };

    // Where the character is.
    let x0 = SIZE;
    let x1 = -1;
    let y0 = SIZE;
    let y1 = -1;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        if (!ink(x, y)) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (x1 < 0) return null;
    // The body is the block under the top edge; the arms stick out either side of it.
    // Its corners are rounded, so take its widest row above the arms.
    let bx0 = x1;
    let bx1 = x0;
    for (let y = y0 + 6; y <= y0 + 24; y++) {
      let a = x0;
      while (a < x1 && !strong(a, y)) a++;
      let z = x1;
      while (z > a && !strong(z, y)) z--;
      bx0 = Math.min(bx0, a);
      bx1 = Math.max(bx1, z);
    }
    // The legs begin where the body stops being solid from side to side.
    const solid = (y) => {
      for (let x = bx0 + 4; x <= bx1 - 4; x++) if (!ink(x, y)) return false;
      return true;
    };
    let by1 = y0 + 6;
    while (by1 < y1 && solid(by1 + 1)) by1++;
    if (bx0 === x0 || bx1 === x1 || by1 >= y1 - 8 || by1 - y0 < 40) return null;

    // The eyes: the darkest marks inside the body. Paint them shut.
    const dark = (x, y) => {
      const i = at(x, y);
      return data[i] + data[i + 1] + data[i + 2] < 66; // darker than the room behind it
    };
    const eyes = [];
    const mid = (bx0 + bx1) >> 1;
    for (const [from, to] of [[bx0, mid], [mid + 1, bx1]]) {
      const e = { x0: SIZE, x1: -1, y0: SIZE, y1: -1 };
      for (let y = y0; y <= by1; y++) {
        for (let x = from; x <= to; x++) {
          if (!dark(x, y)) continue;
          e.x0 = Math.min(e.x0, x);
          e.x1 = Math.max(e.x1, x);
          e.y0 = Math.min(e.y0, y);
          e.y1 = Math.max(e.y1, y);
        }
      }
      if (e.x1 >= 0) eyes.push(e);
    }
    const whole = document.createElement('canvas');
    whole.width = whole.height = SIZE;
    const wg = whole.getContext('2d');
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const inBody = x >= bx0 && x <= bx1 && y >= y0 && y <= by1;
        if (!(inBody ? ink(x, y) : strong(x, y))) data[at(x, y) + 3] = 0;
      }
    }
    const image = new ImageData(data, SIZE, SIZE);
    const awakeData = data.slice(); // before the eyes are shut: the body it wakes up with
    for (const e of eyes) {
      const skin = at(e.x0 - 9, (e.y0 + e.y1) >> 1);
      const inkAt = at(e.x0 + 2, (e.y0 + e.y1) >> 1);
      const lid = [data[inkAt], data[inkAt + 1], data[inkAt + 2]];
      const h = e.y1 - e.y0 + 1;
      const shutTop = e.y0 + Math.round(h * 0.62);
      const shutEnd = shutTop + Math.max(4, Math.round(h * 0.22));
      for (let y = e.y0 - 4; y <= e.y1 + 4; y++) {
        for (let x = e.x0 - 5; x <= e.x1 + 5; x++) {
          const i = at(x, y);
          const shut = y >= shutTop && y < shutEnd;
          const c = shut ? lid : [data[skin], data[skin + 1], data[skin + 2]];
                    data[i] = c[0];
          data[i + 1] = c[1];
          data[i + 2] = c[2];
        }
      }
    }
    // The art's edges were softened against the room's colour. Turn that into real see-through edges, so
    // the character sits cleanly on its shadow and on itself where the parts overlap.
    soften(awakeData);
    wg.putImageData(new ImageData(awakeData, SIZE, SIZE), 0, 0);
    const bodyAwake = cut(whole, bx0, y0, bx1 - bx0 + 1, by1 - y0 + 1);
    soften(data);
    wg.clearRect(0, 0, SIZE, SIZE);
    wg.putImageData(image, 0, 0);
    function soften(data) {
    const flat = data.slice();
    const clear = (x, y) => x < 0 || y < 0 || x >= SIZE || y >= SIZE || flat[at(x, y) + 3] === 0;
    for (let y = y0 - 1; y <= y1 + 1; y++) {
      for (let x = x0 - 1; x <= x1 + 1; x++) {
        const i = at(x, y);
        if (!flat[i + 3]) continue;
        if (!(clear(x - 1, y) || clear(x + 1, y) || clear(x, y - 1) || clear(x, y + 1) || clear(x - 2, y) || clear(x + 2, y) || clear(x, y - 2) || clear(x, y + 2))) continue;
        // The true colour here is the brightest one nearby, inside the character.
        let best = i;
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            if (clear(x + dx, y + dy)) continue;
            const j = at(x + dx, y + dy);
            if (flat[j] > flat[best]) best = j;
          }
        }
        const span = flat[best] - bg[0];
        const a = span > 40 ? Math.max(0, Math.min(1, (flat[i] - bg[0]) / span)) : 1;
        if (a > 0.9) continue;
        data[i] = flat[best];
        data[i + 1] = flat[best + 1];
        data[i + 2] = flat[best + 2];
        data[i + 3] = a < 0.08 ? 0 : Math.round(a * 255);
      }
    }
    }

    const parts = {
      body: cut(whole, bx0, y0, bx1 - bx0 + 1, by1 - y0 + 1),
      armL: cut(whole, x0, y0, bx0 - x0, by1 - y0 + 1),
      armR: cut(whole, bx1 + 1, y0, x1 - bx1, by1 - y0 + 1),
      legs: cut(whole, bx0, by1 + 1, bx1 - bx0 + 1, y1 - by1),
    };
    const foot = y1 + 1;
    const cx = (bx0 + bx1 + 1) / 2;
    const legH = parts.legs.h;
    const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function part(g, p, x, y, sx, sy) {
      g.drawImage(p.image, x, y, p.w * sx, p.h * sy);
    }

    /**
     * Draw it at time `t` (ms) into a context scaled to the face's 720 grid. `awake` is how far out of sleep
     * it is: 0 asleep, 1 standing with its eyes open. It may dip below 0 (gathering itself before it gets up)
     * and pass 1 (the stretch at the top of the spring).
     */
    function draw(g, t, awake) {
      const a = awake || 0;
      const up = Math.max(0, Math.min(1, a));
      if (still) t = BREATH_MS * 0.4;
      g.clearRect(0, 0, SIZE, SIZE);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      const phase = (t % BREATH_MS) / BREATH_MS;
      const b = breath(phase) * (1 - up);
      const over = Math.max(0, a - 1); // stretched past standing
      const dip = Math.max(0, -a); // crouched below sleeping

      // Asleep it sits low on its legs; a breath lifts it a little and fills it out.
      const sink = legH * (0.42 * (1 - up) + 0.3 * dip - 0.5 * over);
      const lift = 7 * b;
      const bodyBottom = foot - legH + sink - lift;
      const sx = 1 + 0.022 * b + 0.1 * dip - 0.12 * over;
      const sy = 1 + 0.034 * b - 0.1 * dip + 0.16 * over;
      const bw = parts.body.w * sx;
      const bh = parts.body.h * sy;
      const left = cx - bw / 2;
      const top = bodyBottom - bh;

      // The floor's shadow gathers under it as it settles.
      const shade = 300 + 16 * (1 - b) * (1 - up) - 30 * over;
      g.fillStyle = 'rgba(10, 8, 7, .5)';
      g.beginPath();
      g.roundRect(cx - shade / 2, foot - 12, shade, 22, 11);
      g.fill();

      part(g, parts.legs, bx0, bodyBottom - 1, 1, (foot - bodyBottom + 1) / legH);
      // The arms hang a little lower in sleep, and ride on the body: one motion, not two.
      const armDrop = parts.body.h * (0.14 * (1 - up) + 0.05 * dip - 0.2 * over);
      part(g, parts.armL, left - parts.armL.w + 1, top + armDrop * sy, 1, sy);
      part(g, parts.armR, left + bw - 1, top + armDrop * sy, 1, sy);
      part(g, a > 0.3 ? bodyAwake : parts.body, left, top, sx, sy);
      if (up >= 1) return;

      // A Z for each breath out, and the two before it still on their way up.
      const headX = left + bw * 0.86;
      const headY = top - 6;
      for (let n = 0; n < 6; n++) {
        const k = n % 3; // three to a breath: small, then larger
        const born = (Math.floor(t / BREATH_MS) - (n < 3 ? 0 : 1)) * BREATH_MS + BREATH_MS * 0.42 + k * 560;
        const age = still ? (n < 3 ? Z_LIFE_MS * (0.62 - 0.2 * k) : -1) : t - born;
        if (age < 0 || age > Z_LIFE_MS) continue;
        const u = age / Z_LIFE_MS;
        const rise = 1 - Math.pow(1 - u, 1.25); // quick away from the head, then slowing
        const x = headX + (124 - 24 * k) * rise + 60 * up + 10 * Math.sin(u * 5.2 + k * 2.1); // the first goes furthest, so they never bunch
        const y = headY - (136 - 26 * k) * rise - 90 * up; // waking blows them away
        const cell = (2.4 + 3.6 * rise) * (0.8 + 0.2 * k);
        const alpha = Math.min(1, u / 0.12) * (1 - ease((u - 0.5) / 0.5)) * 0.78 * (1 - up);
        g.save();
        g.translate(x, y);
        g.rotate((-10 + 9 * Math.sin(u * 4.4 + k)) * (Math.PI / 180));
        g.globalAlpha = alpha;
        g.fillStyle = '#f4ece4';
        for (const [zx, zy, zw, zh] of Z_CELLS) g.fillRect((zx - 2.5) * cell, (zy - 2.5) * cell, zw * cell + 0.5, zh * cell + 0.5);
        g.restore();
      }
    }

    return { draw };
  }

  const WAKE_MS = 620;
  const DOZE_MS = 1100;
  /** How awake it is `ms` after being woken: a short crouch, then a spring up that overshoots and settles. */
  function waking(ms) {
    const u = ms / WAKE_MS;
    if (u >= 1) return 1;
    if (u < 0.16) return -0.5 * Math.sin((Math.PI * u) / 0.16);
    const v = (u - 0.16) / 0.84;
    return 1 - Math.exp(-4 * v) * Math.cos(11 * v) * (1 - v);
  }
  /** And `ms` after it is left alone again: it stands a moment, then sinks back and its eyes close. */
  function dozing(ms) {
    return 1 - ease((ms - 250) / (DOZE_MS - 250));
  }

  window.RelaySleep = { make, breath, waking, dozing, WAKE_MS, DOZE_MS };
})();
