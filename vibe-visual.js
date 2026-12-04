/*
 * vibe-visual.js — 振動の大きさ・頻度で変化する「光の粒子の波」アニメーション
 *
 *   振動：小 → 青〜シアンの穏やかな波、星空
 *   振動：中 → 青＋オレンジの光、うねりが高くなり、空に雲（もや）が広がる
 *   振動：大 → 紫〜マゼンタ、鋭い山と波頭のトゲ、稲妻・渦・破片
 *
 * 色は段階ごとに切り替えるのではなく、振動の大きさ（0〜1）に合わせて連続的に混ざる（グラデーション）。
 * 振動の「頻度」（検知回数/分）は波の流れる速さに反映する。
 *
 * 使い方:
 *   VibeVisual.init({ canvas, onLevel })
 *   VibeVisual.setVibration(speed)   // onMotion の揺れの値（m/s）を毎サンプル
 *   VibeVisual.pulse(strength)       // しきい値を超える振動を検知した時（0〜1）
 *   VibeVisual.setTempo(eventsPerMin)
 *   VibeVisual.setDemo(true)         // センサーなしで小→中→大を自動で巡回
 */
(function () {
  'use strict';

  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

  // 実車で調整する値
  const CONFIG = {
    fullScale: 0.75,     // 揺れ（m/s）がこの値で大きさ最大
    attack: 6,           // 大きくなる速さ（/秒）
    release: 0.7,        // 落ち着く速さ（/秒）
    levelHoldMs: 700,    // 段階表示を切り替えるまでの待ち（ちらつき防止）
    maxDpr: 2
  };

  // 段階ごとの表示（音楽の曲調「穏やか/ノリ/激しい」と同じ区切り）
  const LEVELS = [
    { key: 'small', title: '振動：小', sub: '穏やかな世界が続く…', foot: '平和な旅を継続中' },
    { key: 'mid',   title: '振動：中', sub: '空に雲が広がる…', foot: '新たなエリアが出現' },
    { key: 'large', title: '振動：大', sub: '世界が大きく揺れる…！', foot: '特別なイベントが発生！' }
  ];
  const levelOf = I => (I < 0.34 ? 0 : (I < 0.67 ? 1 : 2));
  const PEAK_Z = 0.34;

  // パレット：[深い色, 中間, 波頭, 差し色]
  const PALETTES = [
    ['#0a4a86', '#1db4ea', '#c4f7ff', '#5fe8ff'],   // 小：青〜シアン
    ['#1b4cb0', '#5aa6ff', '#fff0d8', '#ff9a3c'],   // 中：青＋オレンジ
    ['#3b3fe6', '#9b3cff', '#ffe6f6', '#ff6fb0']    // 大：電光ブルー＋紫＋ピンク
  ];
  const SKY = [
    { top: [1, 2, 6], hor: [3, 14, 30] },
    { top: [2, 3, 9], hor: [18, 14, 30] },
    { top: [5, 1, 12], hor: [30, 8, 46] }
  ];

  const hexRgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const PAL_RGB = PALETTES.map(p => p.map(hexRgb));
  const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  const rgba = (c, a) => 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + a.toFixed(3) + ')';

  // 3つのパレットを I（0〜1）で連続的に混ぜる
  function paletteColor(I, idx) {
    const f = clamp(I, 0, 1) * 2;
    const a = Math.min(1, Math.floor(f));
    return mix3(PAL_RGB[a][idx], PAL_RGB[a + 1][idx], f - a);
  }
  function skyColor(I, key) {
    const f = clamp(I, 0, 1) * 2;
    const a = Math.min(1, Math.floor(f));
    return mix3(SKY[a][key], SKY[a + 1][key], f - a);
  }

  // 疑似乱数ノイズ
  function hash(x, y) { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); }
  function vnoise(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return (lerp(lerp(a, b, u), lerp(c, d, u), v)) * 2 - 1;
  }

  // 光の粒（にじみ）を色ごとに事前に描いておく（毎フレームのグラデーション生成を避ける）
  function makeSprite(rgb) {
    const s = 64, c = document.createElement('canvas');
    c.width = c.height = s;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    grd.addColorStop(0, 'rgba(255,255,255,0.95)');
    grd.addColorStop(0.18, rgba(rgb, 0.85));
    grd.addColorStop(0.45, rgba(rgb, 0.25));
    grd.addColorStop(1, rgba(rgb, 0));
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    return c;
  }

  const S = {
    canvas: null, ctx: null, W: 0, H: 0, dpr: 1,
    I: 0, peakIn: 0, demo: false, demoStart: 0, demoPeriod: 24,
    tempo: 1, t: 0, last: 0, running: false, raf: 0,
    cols: 110, rows: 36, baseCols: 110, baseRows: 36, frameAvg: 16, lastAdapt: 0,
    pulses: [], bolts: [], debris: [], flash: 0,
    stars: [], clouds: [], sprites: [], colorStyles: [], bokeh: [], dust: [],
    bloom: null, bloomCtx: null,
    level: 0, candidate: 0, candidateSince: 0, onLevel: null,
    reduced: false
  };

  // ===== 波の高さ =====
  // x: 0（左）〜1（右）, z: 0（手前）〜1（奥）
  function height(x, z, t, I) {
    const sp = S.tempo * (0.8 + 0.6 * I);
    let h = 0.10 * Math.sin(x * 6.0 + t * 0.8 * sp + z * 5.0)
          + 0.07 * Math.sin(x * 13.0 - t * 1.2 * sp + z * 11.0)
          + 0.05 * vnoise(x * 6 + t * 0.3 * sp, z * 6);
    h *= 0.55 + 1.5 * I;                            // 振動が大きいほどうねりが大きい

    // 右寄りの山（振動が大きいほど高く鋭く）
    const sx = lerp(0.24, 0.12, I), sz = lerp(0.32, 0.2, I);
    const dx = (x - 0.62) / sx, dz = (z - PEAK_Z) / sz;
    const peak = Math.exp(-(dx * dx + dz * dz)) * (0.1 + 0.95 * Math.pow(I, 1.3));
    h += peak;

    // 波頭のトゲ（振動：中〜大で増える）
    if (I > 0.25) {
      const n = vnoise(x * 42 + t * 1.6 * sp, z * 30 - t * 0.8);
      h += Math.max(0, n) * (I - 0.25) * 0.4 * (0.35 + peak * 1.6);
    }

    // 振動を検知した時の衝撃の波紋
    for (const p of S.pulses) {
      const age = t - p.t0;
      const d = Math.hypot((x - p.x) * 1.6, z - p.z);
      const ring = d - age * 0.7;
      h += p.a * Math.exp(-ring * ring * 70) * Math.exp(-age * 1.4);
    }
    return h;
  }

  // 疑似3Dの投影（奥ほど小さく、地平線へ）
  function project(x, z, h) {
    const W = S.W, H = S.H;
    const horizon = H * 0.3;
    const near = Math.pow(1 - z, 1.5);              // 0（奥）〜1（手前）
    const p = 0.25 + 0.75 * near;
    const sx = (x - 0.5) * W * (1.2 + 0.4 * near) + W / 2;
    const amp = Math.max(H, W * 0.45) * 0.42;      // 横長の画面でも山が低くならないように
    const sy = horizon + near * (H - horizon) * 1.05 - h * amp * p;
    return [sx, sy, p];
  }

  // ===== 背景（空・星・雲・渦） =====
  function drawSky(ctx, I, t) {
    const W = S.W, H = S.H;
    const top = skyColor(I, 'top'), hor = skyColor(I, 'hor');
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, rgba(top, 1));
    g.addColorStop(0.3, rgba(mix3(hor, [255, 255, 255], S.flash * 0.25), 1));
    g.addColorStop(0.62, rgba(mix3(top, hor, 0.35), 1));
    g.addColorStop(1, rgba(top, 1));
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    ctx.globalCompositeOperation = 'lighter';
    // 星（穏やかな時ほど見える）
    const starA = 1 - smooth(0.45, 0.95, I) * 0.75;
    for (const s of S.stars) {
      const a = starA * (0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * s.rate + s.phase)));
      ctx.fillStyle = 'rgba(200,230,255,' + (a * s.b).toFixed(3) + ')';
      ctx.fillRect(s.x * W, s.y * H, s.r * S.dpr, s.r * S.dpr);
    }

    // 雲・もや（振動：中で広がり、大では紫がかる）
    const cloudA = smooth(0.2, 0.55, I) * (1 - 0.35 * smooth(0.8, 1, I));
    if (cloudA > 0.01) {
      const warm = mix3([255, 150, 70], [190, 70, 255], smooth(0.6, 0.95, I));
      for (const c of S.clouds) {
        const cx = ((c.x + t * c.v) % 1.4 - 0.2) * W;
        const cy = c.y * H, r = c.r * Math.max(W, H);
        const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
        gr.addColorStop(0, rgba(warm, 0.16 * cloudA * c.a));
        gr.addColorStop(1, rgba(warm, 0));
        ctx.fillStyle = gr;
        ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
      }
    }

    // 渦（振動：大）
    const swirlA = smooth(0.62, 0.95, I);
    if (swirlA > 0.01) {
      const cx = W * 0.82, cy = H * 0.17, R = Math.min(W, H) * 0.28;
      const n = 220;
      for (let k = 0; k < n; k++) {
        const a = k / n, arm = k % 3;
        const r = R * Math.pow(a, 0.8);
        const th = a * TAU * 2.2 - t * 0.9 + arm * TAU / 3;
        const x = cx + Math.cos(th) * r, y = cy + Math.sin(th) * r * 0.55;
        const sz = S.dpr * (3 + 9 * (1 - a));
        ctx.globalAlpha = swirlA * (0.55 - 0.4 * a);
        ctx.drawImage(S.sprites[2 * 4 + (k % 2 ? 1 : 3)], x - sz / 2, y - sz / 2, sz, sz);
      }
      ctx.globalAlpha = 1;
    }
  }

  // ===== 粒子の波 =====
  function drawWaves(ctx, I, t) {
    const cols = S.cols, rows = S.rows;
    const xs = new Float32Array(cols), ys = new Float32Array(cols), ps = new Float32Array(cols), hs = new Float32Array(cols);
    const bins = [];
    for (let b = 0; b < 12; b++) bins.push(new Path2D());
    const glows = [];
    const f = clamp(I, 0, 1) * 2;
    const palA = Math.min(1, Math.floor(f)), frac = f - palA;
    const deepC = paletteColor(I, 0), midC = paletteColor(I, 1), accC = paletteColor(I, 3);
    const crest = 0.28 + 0.25 * (1 - I);
    ctx.globalCompositeOperation = 'lighter';

    for (let r = 0; r < rows; r++) {
      const z = 1 - r / (rows - 1);                 // 奥から手前へ
      for (let i = 0; i < cols; i++) {
        const x = i / (cols - 1);
        const h = height(x, z, t, I);
        const pr = project(x, z, h);
        xs[i] = pr[0]; ys[i] = pr[1]; ps[i] = pr[2]; hs[i] = h;
      }
      const near = ps[0];

      // 光の筋（行ごとの線）。左側ほど差し色（オレンジ等）が混ざる
      const lineGrad = ctx.createLinearGradient(xs[0], 0, xs[cols - 1], 0);
      const warmLeft = mix3(midC, accC, 0.35 + 0.45 * smooth(0.15, 0.6, I));
      lineGrad.addColorStop(0, rgba(warmLeft, 0.1 + 0.28 * near));
      lineGrad.addColorStop(0.55, rgba(midC, 0.08 + 0.22 * near));
      lineGrad.addColorStop(1, rgba(mix3(deepC, accC, 0.4), 0.08 + 0.2 * near));
      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = S.dpr * (0.5 + 1.3 * near);
      ctx.beginPath();
      ctx.moveTo(xs[0], ys[0]);
      for (let i = 1; i < cols; i++) ctx.lineTo(xs[i], ys[i]);
      ctx.stroke();

      // 粒。色は「パレットの組（振動の大きさで混ぜる）× 高さ」で選ぶ
      for (let i = 0; i < cols; i++) {
        const hr = hash(i * 1.37, r * 2.11);
        const pal = (hr < frac ? palA + 1 : palA);
        const h = hs[i];
        let tone = h > crest ? 2 : (h > crest * 0.35 ? 1 : 0);
        if (tone < 2 && hash(i * 3.1, r * 0.7) < (0.5 - (i / cols)) * 0.6 * (0.4 + I)) tone = 3;   // 左の暖色の筋
        const b = pal * 4 + tone;
        const s = S.dpr * (0.6 + 1.7 * ps[i]) * (tone === 2 ? 1.4 : 1);
        bins[b].rect(xs[i] - s / 2, ys[i] - s / 2, s, s);
        if (tone === 2 && glows.length < 600) glows.push(b, xs[i], ys[i], ps[i], h);
        // 波頭から舞い上がるしぶき（振動が大きいほど多く高い）
        if (tone === 2) {
          const nSpray = (hr * 7 | 0) % (1 + Math.round(1 + I * 3));
          for (let q = 0; q < nSpray; q++) {
            const rx = hash(i + q * 13.7, r + S.t * 3.1), ry = hash(r + q * 7.3, i - S.t * 2.3);
            const ox = (rx - 0.5) * S.dpr * 14 * ps[i];
            const oy = -ry * ry * S.H * (0.02 + 0.07 * I) * ps[i];
            const ss = s * (0.4 + 0.5 * rx);
            bins[pal * 4 + 2].rect(xs[i] + ox - ss / 2, ys[i] + oy - ss / 2, ss, ss);
          }
        }
      }
    }

    for (let b = 0; b < 12; b++) {
      ctx.fillStyle = S.colorStyles[b];
      ctx.fill(bins[b]);
    }

    // 波頭のにじみ
    for (let k = 0; k < glows.length; k += 5) {
      const b = glows[k], x = glows[k + 1], y = glows[k + 2], p = glows[k + 3];
      const g = S.dpr * (5 + 20 * p * (0.45 + I));
      ctx.globalAlpha = 0.35 + 0.35 * p;
      ctx.drawImage(S.sprites[b], x - g / 2, y - g / 2, g, g);
    }
    ctx.globalAlpha = 1;
  }

  // ===== 漂う光の粒（山のまわりを舞う） =====
  function drawDust(ctx, I, dt) {
    ctx.globalCompositeOperation = 'lighter';
    const f = clamp(I, 0, 1) * 2, palA = Math.min(1, Math.floor(f)), frac = f - palA;
    for (const d of S.dust) {
      d.life += dt * d.speed * (0.6 + I);
      if (d.life > 1) { d.life = 0; d.x = 0.3 + Math.random() * 0.65; d.z = 0.15 + Math.random() * 0.5; }
      const h = height(d.x, d.z, S.t, I) + d.life * (0.15 + 0.5 * I);
      const pr = project(d.x + Math.sin(S.t + d.seed) * 0.01, d.z, h);
      const pal = d.seed % 1 < frac ? palA + 1 : palA;
      const g = S.dpr * (2 + 6 * pr[2]) * (0.6 + I);
      ctx.globalAlpha = Math.sin(Math.PI * d.life) * (0.25 + 0.55 * I);
      ctx.drawImage(S.sprites[pal * 4 + (d.seed * 10 % 2 < 1 ? 2 : 1)], pr[0] - g / 2, pr[1] - g / 2, g, g);
    }
    ctx.globalAlpha = 1;
  }

  // ===== 光のにじみ（縮小して拡大し直すだけの軽いブルーム） =====
  function drawBloom(ctx, I) {
    if (!S.bloom) return;
    const bw = S.bloom.width, bh = S.bloom.height;
    S.bloomCtx.globalCompositeOperation = 'copy';
    S.bloomCtx.drawImage(S.canvas, 0, 0, bw, bh);
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.45 + 0.25 * I;
    ctx.drawImage(S.bloom, 0, 0, S.W, S.H);
    ctx.globalAlpha = 1;
  }

  // ===== 手前のボケた大きな粒と、足元のもや =====
  function drawForeground(ctx, I, t) {
    const W = S.W, H = S.H;
    ctx.globalCompositeOperation = 'lighter';
    const fogC = paletteColor(I, 1);
    const fg = ctx.createLinearGradient(0, H * 0.72, 0, H);
    fg.addColorStop(0, rgba(fogC, 0));
    fg.addColorStop(1, rgba(fogC, 0.16 + 0.12 * I));
    ctx.fillStyle = fg;
    ctx.fillRect(0, H * 0.72, W, H * 0.28);
    const f = clamp(I, 0, 1) * 2, palA = Math.min(1, Math.floor(f)), frac = f - palA;
    for (const b of S.bokeh) {
      const x = ((b.x + t * b.v) % 1.2 - 0.1) * W;
      const y = (b.y + Math.sin(t * 0.5 + b.seed) * 0.01) * H;
      const r = b.r * Math.min(W, H);
      const pal = b.seed % 1 < frac ? palA + 1 : palA;
      ctx.globalAlpha = b.a * (0.5 + 0.5 * I);
      ctx.drawImage(S.sprites[pal * 4 + 1], x - r, y - r, r * 2, r * 2);
    }
    ctx.globalAlpha = 1;
  }

  // ===== 稲妻・破片 =====
  function makeBolt(x0, y0, x1, y1, spread) {
    let pts = [[x0, y0], [x1, y1]];
    for (let depth = 0; depth < 6; depth++) {
      const next = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const mx = (a[0] + b[0]) / 2 + (Math.random() - 0.5) * spread;
        const my = (a[1] + b[1]) / 2 + (Math.random() - 0.5) * spread * 0.3;
        next.push([mx, my], b);
      }
      pts = next;
      spread *= 0.55;
    }
    return pts;
  }

  function spawnBolt() {
    const W = S.W, H = S.H;
    const target = project(0.62, PEAK_Z, height(0.62, PEAK_Z, S.t, S.I));
    const x0 = W * (0.15 + Math.random() * 0.8);
    const main = makeBolt(x0, -10, target[0] + (Math.random() - 0.5) * W * 0.3, target[1] - H * 0.05, W * 0.25);
    const branches = [];
    for (let k = 0; k < 2; k++) {
      const from = main[(Math.random() * main.length * 0.7) | 0];
      branches.push(makeBolt(from[0], from[1], from[0] + (Math.random() - 0.5) * W * 0.35, from[1] + H * (0.1 + Math.random() * 0.2), W * 0.08));
    }
    S.bolts.push({ paths: [main].concat(branches), life: 0.5, age: 0 });
    S.flash = Math.min(1, S.flash + (S.reduced ? 0.15 : 0.6));
  }

  function drawBolts(ctx, dt) {
    ctx.globalCompositeOperation = 'lighter';
    for (const b of S.bolts) {
      b.age += dt;
      const a = Math.max(0, 1 - b.age / b.life) * (0.6 + 0.4 * Math.random());
      const passes = [[10, 'rgba(150,80,255,', 0.18], [4, 'rgba(190,130,255,', 0.5], [1.4, 'rgba(240,235,255,', 1]];
      for (const [w, col, al] of passes) {
        ctx.lineWidth = w * S.dpr;
        ctx.strokeStyle = col + (al * a).toFixed(3) + ')';
        for (const path of b.paths) {
          ctx.beginPath();
          ctx.moveTo(path[0][0], path[0][1]);
          for (let i = 1; i < path.length; i++) ctx.lineTo(path[i][0], path[i][1]);
          ctx.stroke();
        }
      }
    }
    S.bolts = S.bolts.filter(b => b.age < b.life);
  }

  function spawnDebris(n) {
    const pk = project(0.62, PEAK_Z, height(0.62, PEAK_Z, S.t, S.I));
    for (let k = 0; k < n; k++) {
      const ang = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
      const v = (0.3 + Math.random() * 0.7) * S.H * 0.9;
      S.debris.push({
        x: pk[0] + (Math.random() - 0.5) * S.W * 0.1, y: pk[1],
        vx: Math.cos(ang) * v, vy: Math.sin(ang) * v,
        rot: Math.random() * TAU, vr: (Math.random() - 0.5) * 8,
        size: S.dpr * (2 + Math.random() * 6), life: 1.2 + Math.random() * 0.8, age: 0
      });
    }
  }

  function drawDebris(ctx, dt) {
    ctx.globalCompositeOperation = 'source-over';
    for (const d of S.debris) {
      d.age += dt;
      d.vy += S.H * 1.2 * dt;
      d.x += d.vx * dt; d.y += d.vy * dt; d.rot += d.vr * dt;
      const a = Math.max(0, 1 - d.age / d.life);
      ctx.save();
      ctx.translate(d.x, d.y); ctx.rotate(d.rot);
      ctx.fillStyle = 'rgba(22,10,36,' + a.toFixed(3) + ')';
      ctx.strokeStyle = 'rgba(255,140,200,' + (0.35 * a).toFixed(3) + ')';
      ctx.lineWidth = S.dpr;
      ctx.beginPath();
      ctx.moveTo(-d.size, -d.size * 0.6); ctx.lineTo(d.size * 0.8, -d.size * 0.8);
      ctx.lineTo(d.size, d.size * 0.5); ctx.lineTo(-d.size * 0.6, d.size);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    S.debris = S.debris.filter(d => d.age < d.life && d.y < S.H + 40);
  }

  // ===== ループ =====
  function frame(now) {
    if (!S.running) return;
    S.raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, S.last ? (now - S.last) / 1000 : 0.016);
    S.last = now;
    S.t += dt * (S.reduced ? 0.5 : 1);

    // 目標の大きさ（センサー or デモ）
    let target;
    if (S.demo) {
      const ph = ((now - S.demoStart) / 1000) / S.demoPeriod;
      target = 0.5 - 0.5 * Math.cos(ph * TAU);
      if (Math.random() < dt * (0.3 + 1.5 * target)) VibeVisual.pulse(0.4 + 0.6 * target);
    } else {
      target = S.peakIn;
    }
    S.peakIn = 0;
    const k = target > S.I ? CONFIG.attack : CONFIG.release;
    S.I += (target - S.I) * (1 - Math.exp(-k * dt));
    const I = S.I;

    // 稲妻（振動：大）
    if (I > 0.67 && Math.random() < dt * (0.25 + 2.2 * (I - 0.67))) spawnBolt();
    S.flash = Math.max(0, S.flash - dt * 3);

    const ctx = S.ctx;
    drawSky(ctx, I, S.t);
    drawWaves(ctx, I, S.t);
    drawDust(ctx, I, dt);
    drawBolts(ctx, dt);
    drawBloom(ctx, I);
    drawDebris(ctx, dt);
    drawForeground(ctx, I, S.t);
    S.pulses = S.pulses.filter(p => S.t - p.t0 < 2.5);

    updateLevel(I, now);
    adaptQuality(dt * 1000, now);
  }

  function updateLevel(I, now) {
    const raw = levelOf(I);
    if (raw !== S.candidate) { S.candidate = raw; S.candidateSince = now; }
    if (S.candidate !== S.level && now - S.candidateSince > CONFIG.levelHoldMs) {
      S.level = S.candidate;
      if (S.onLevel) S.onLevel(LEVELS[S.level], S.level);
    }
    if (S.onFrame) S.onFrame(I, S.level);
  }

  // 端末が重い時は粒の数を減らす
  function adaptQuality(ms, now) {
    S.frameAvg = lerp(S.frameAvg, ms, 0.05);
    if (now - S.lastAdapt < 2000) return;
    if (S.frameAvg > 24 && S.cols > 48) {
      S.cols -= 12; S.rows = Math.max(18, S.rows - 3); S.lastAdapt = now;
    } else if (S.frameAvg < 14 && S.cols < S.baseCols) {
      S.cols += 6; S.rows = Math.min(S.baseRows, S.rows + 1); S.lastAdapt = now;
    }
  }

  function resize() {
    const c = S.canvas, rect = c.getBoundingClientRect();
    S.dpr = Math.min(CONFIG.maxDpr, window.devicePixelRatio || 1);
    S.W = Math.max(1, Math.round(rect.width * S.dpr));
    S.H = Math.max(1, Math.round(rect.height * S.dpr));
    c.width = S.W; c.height = S.H;
    if (!S.bloom) { S.bloom = document.createElement('canvas'); S.bloomCtx = S.bloom.getContext('2d'); }
    S.bloom.width = Math.max(1, Math.round(S.W / 6));
    S.bloom.height = Math.max(1, Math.round(S.H / 6));
    S.bloomCtx.imageSmoothingEnabled = true;
  }

  function seedScene() {
    S.stars = [];
    for (let i = 0; i < 140; i++) {
      S.stars.push({ x: Math.random(), y: Math.random() * 0.42, r: Math.random() < 0.85 ? 1 : 2, b: 0.4 + Math.random() * 0.6, rate: 0.5 + Math.random() * 2, phase: Math.random() * TAU });
    }
    S.clouds = [];
    for (let i = 0; i < 7; i++) {
      S.clouds.push({ x: Math.random() * 1.4, y: 0.12 + Math.random() * 0.25, r: 0.12 + Math.random() * 0.18, v: 0.004 + Math.random() * 0.01, a: 0.6 + Math.random() * 0.4 });
    }
    S.dust = [];
    for (let i = 0; i < 160; i++) {
      S.dust.push({ x: 0.3 + Math.random() * 0.65, z: 0.15 + Math.random() * 0.5, life: Math.random(), speed: 0.15 + Math.random() * 0.35, seed: Math.random() * 10 });
    }
    S.bokeh = [];
    for (let i = 0; i < 18; i++) {
      S.bokeh.push({ x: Math.random() * 1.2, y: 0.78 + Math.random() * 0.22, r: 0.02 + Math.random() * 0.05, v: 0.005 + Math.random() * 0.015, a: 0.08 + Math.random() * 0.12, seed: Math.random() * 10 });
    }
    S.sprites = []; S.colorStyles = [];
    for (let p = 0; p < 3; p++) {
      for (let k = 0; k < 4; k++) {
        S.sprites.push(makeSprite(PAL_RGB[p][k]));
        S.colorStyles.push(rgba(PAL_RGB[p][k], k === 2 ? 0.95 : 0.75));
      }
    }
  }

  const VibeVisual = {
    config: CONFIG,
    levels: LEVELS,

    init(opts) {
      S.canvas = opts.canvas;
      S.ctx = S.canvas.getContext('2d');
      S.onLevel = opts.onLevel || null;
      S.onFrame = opts.onFrame || null;
      S.reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      seedScene();
      resize();
      if (window.ResizeObserver) new ResizeObserver(resize).observe(S.canvas);
      else window.addEventListener('resize', resize);
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.stop(); else this.start();
      });
      if (S.onLevel) S.onLevel(LEVELS[0], 0);
      this.start();
    },

    start() {
      if (S.running) return;
      S.running = true; S.last = 0;
      S.raf = requestAnimationFrame(frame);
    },
    stop() { S.running = false; cancelAnimationFrame(S.raf); },

    // onMotion から毎サンプル。フレームごとに最大値を拾う
    setVibration(speed) {
      const v = clamp(speed / CONFIG.fullScale, 0, 1);
      if (v > S.peakIn) S.peakIn = v;
    },

    // しきい値を超える振動（strength 0〜1）
    pulse(strength) {
      const s = clamp(strength, 0, 1);
      S.pulses.push({ x: 0.35 + Math.random() * 0.5, z: 0.25 + Math.random() * 0.4, a: 0.12 + 0.25 * s, t0: S.t });
      if (S.pulses.length > 6) S.pulses.shift();
      if (S.I > 0.5) spawnDebris(Math.round(6 + 16 * s * S.I));
      if (S.I > 0.67 && s > 0.6 && Math.random() < 0.6) spawnBolt();
    },

    // 振動の頻度（検知回数/分）→ 波の流れる速さ
    setTempo(eventsPerMin) {
      S.tempo = 0.7 + clamp((eventsPerMin || 0) / 20, 0, 1) * 1.6;
    },

    setDemo(on, opts) {
      S.demo = !!on;
      S.demoStart = performance.now();
      if (opts && opts.period) S.demoPeriod = opts.period;
    },
    isDemo() { return S.demo; },
    getIntensity() { return S.I; },
    getLevel() { return S.level; },
    _state: S
  };

  window.VibeVisual = VibeVisual;
})();
