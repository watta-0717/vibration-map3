/*
 * vibe-music.js — 振動の「頻度」と「大きさ」から音楽生成AIで曲を作り、届き次第再生する
 *
 * 流れ:
 *   1. index.html の onMotion から毎サンプル pushSample()、振動検知時に onDetection() が呼ばれる
 *   2. 直近 60 秒の振動を集計（大きさ = 平均/最大の揺れ、頻度 = 検知回数/分 と 揺れの周波数Hz）
 *   3. 集計値を BPM・ジャンル・音色のプロンプトに変換して、作曲AIに生成を依頼
 *   4. 生成状況をポーリングし、再生できる URL が届いた時点ですぐ再生
 *   5. 音声警告の間は曲を一時停止し、警告が終わったら再開
 *
 * 作曲AI:
 *   - Mureka（既定）: 公式API https://api.mureka.ai の BGM（インスト）生成
 *   - Suno: 公式の公開APIがないため互換API（既定 https://api.sunoapi.org）
 * API キーは HTML に書かず、music-proxy/（Cloudflare Worker）経由で呼ぶのが推奨です。
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'vibmap.music.settings';
  const OLD_STORAGE_KEY = 'vibmap.suno.settings';   // 以前の版の設定（Suno のキーを引き継ぐ）

  const DEFAULTS = {
    enabled: false,
    provider: 'mureka',      // mureka | suno
    proxyUrl: '',            // 推奨: Cloudflare Worker の URL（例 https://music-proxy.xxxx.workers.dev）
    appToken: '',            // プロキシの APP_TOKEN と同じ値（設定した場合のみ）

    // Mureka（直接接続用。この端末の localStorage にだけ保存）
    murekaKey: '',
    murekaBase: 'https://api.mureka.ai',
    murekaModel: 'auto',
    murekaCount: 1,          // 1回の依頼で作る曲数（1〜3、曲数ぶん課金）
    murekaStream: false,     // ストリーミング再生（試験的）

    // Suno（互換API）
    apiKey: '',
    apiBase: 'https://api.sunoapi.org',
    callbackUrl: '',         // 直接接続時の完了通知先（空なら自動）
    model: 'V6',

    durationSec: 90,         // 曲の長さ（Suno の V5_5 / V6 系、Mureka の mureka-9.5 のみ有効）
    cooldownSec: 90,         // 次の生成依頼までの最短間隔
    maxPerRide: 10,          // 1 回の起動で生成する上限（使いすぎ防止）
    instrumental: true,      // ボーカルなし（Suno のみ。Mureka は常にインスト）
    genre: 'auto',
    switchMode: 'immediate'  // immediate: 届いたらすぐ切り替え / queue: 今の曲が終わってから
  };

  // 振動 → 音楽 の対応づけ。実車で試しながら調整する値
  const CONFIG = {
    windowMs: 60000,         // 集計する時間幅
    hzWindowMs: 5000,        // 周波数推定に使う時間幅
    pollMs: 4000,            // 生成状況の確認間隔
    timeoutMs: 5 * 60 * 1000,
    avgFullScale: 0.8,       // 平均の揺れが「しきい値 × この値」で大きさ最大
    peakFullScale: 2.0,      // 最大の揺れが「しきい値 × この値」で大きさ最大
    eventsFullScale: 20,     // 検知回数/分 がこの値で頻度最大
    bpmMin: 80,
    bpmMax: 160
  };

  const GENRES = {
    auto: {
      label: '自動（揺れで変化）',
      styles: [
        'chill lo-fi hip hop, mellow electric piano, soft brushed drums',
        'groovy funk rock, slap bass, tight drums, wah guitar',
        'hard rock, distorted electric guitars, pounding drums'
      ]
    },
    rock: {
      label: 'ロック',
      styles: [
        'soft rock, clean guitar arpeggios, gentle drums',
        'driving rock, punchy drums, crunchy guitars',
        'heavy metal, double kick drums, shredding guitar solo'
      ]
    },
    edm: {
      label: 'EDM',
      styles: [
        'chill house, warm pads, soft kick',
        'electro house, four-on-the-floor kick, synth bass',
        'hard techno, aggressive synth leads, heavy kick'
      ]
    },
    citypop: {
      label: 'シティポップ',
      styles: [
        'japanese city pop, smooth electric piano, laid-back groove',
        'japanese city pop, funky bass, bright brass section',
        '80s japanese city pop, synth brass, fast energetic groove'
      ]
    }
  };

  const ENERGY_BANDS = [
    { name: 'calm',    label: '穏やか', mood: 'relaxed, smooth cruising' },
    { name: 'groove',  label: 'ノリ',   mood: 'energetic, open road' },
    { name: 'intense', label: '激しい', mood: 'intense, adrenaline rush' }
  ];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ===== 作曲AIごとの違い =====
  const PROVIDERS = {
    mureka: {
      label: 'Mureka',
      models: ['auto', 'mureka-9.5', 'mureka-9', 'mureka-8', 'mureka-7.6'],
      hasKey: s => !!s.murekaKey,

      buildBody(plan, s) {
        const body = {
          model: s.murekaModel || 'auto',
          prompt: plan.style.slice(0, 1000),
          n: clamp(Number(s.murekaCount) || 1, 1, 3)
        };
        // 長さ指定は mureka-9.5 のみ対応（他モデルに付けると 400 になる）
        if (body.model === 'mureka-9.5') body.duration = clamp(Number(s.durationSec) || 90, 10, 360);
        if (s.murekaStream) body.stream = true;
        return body;
      },

      directRequest(kind, s, arg) {
        const base = (s.murekaBase || DEFAULTS.murekaBase).replace(/\/+$/, '');
        const auth = { Authorization: 'Bearer ' + s.murekaKey };
        if (kind === 'generate') {
          return [base + '/v1/instrumental/generate', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
            body: JSON.stringify(arg)
          }];
        }
        return [base + '/v1/instrumental/query/' + encodeURIComponent(arg), { method: 'GET', headers: auth }];
      },

      // Mureka は結果をそのまま返す（Suno のような {code, data} の包みがない）
      unwrap: json => json,
      taskIdOf: data => data && data.id,

      parseStatus(data, plan) {
        const status = (data && data.status) || '';
        const choices = Array.isArray(data && data.choices) ? data.choices : [];
        const tracks = choices.map((c, i) => ({
          id: c.id || (data.id + '-' + i),
          title: plan.title + (choices.length > 1 ? ' ' + 'ABC'[i] : ''),
          tags: plan.style,
          image: '',
          duration: c.duration || null,
          finalUrl: c.url || c.mp3_url || '',
          streamUrl: c.stream_url || c.streamUrl || (i === 0 ? (data.stream_url || '') : '')
        }));
        if (status === 'succeeded') return { tracks, done: true };
        if (['failed', 'timeouted', 'cancelled'].indexOf(status) >= 0) {
          return { tracks, error: data.failed_reason || status };
        }
        // preparing / queued / running / streaming / reviewing
        return { tracks, label: status };
      }
    },

    suno: {
      label: 'Suno',
      models: ['V6', 'V6_MINI', 'V6_WILD', 'V5_5'],
      hasKey: s => !!s.apiKey,

      buildBody(plan, s) {
        if (s.instrumental) {
          const body = {
            customMode: true,
            instrumental: true,
            model: s.model,
            style: plan.style,
            title: plan.title,
            negativeTags: 'vocals, singing, spoken words',
            styleWeight: 0.7
          };
          if (['V5_5', 'V6', 'V6_MINI', 'V6_WILD'].indexOf(s.model) >= 0) {
            body.duration = clamp(Number(s.durationSec) || 90, 10, 360);
          }
          return body;
        }
        // ボーカルありは歌詞を Suno に任せる（customMode:false では title などを送れない）
        return {
          customMode: false,
          instrumental: false,
          model: s.model,
          prompt: 'A Japanese song about the thrill of riding a motorcycle. ' + plan.style,
          style: plan.style
        };
      },

      directRequest(kind, s, arg) {
        const base = (s.apiBase || DEFAULTS.apiBase).replace(/\/+$/, '');
        const auth = { Authorization: 'Bearer ' + s.apiKey };
        if (kind === 'generate') {
          // sunoapi.org は callBackUrl 必須。結果はポーリングで取るので、通知が届かなくても再生できる
          const body = Object.assign({}, arg, { callBackUrl: sunoCallbackUrl(s) });
          return [base + '/api/v1/generate', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
            body: JSON.stringify(body)
          }];
        }
        return [base + '/api/v1/generate/record-info?taskId=' + encodeURIComponent(arg), { method: 'GET', headers: auth }];
      },

      unwrap(json) {
        if (json && json.code !== undefined && Number(json.code) !== 200) throw new Error(json.msg || ('code ' + json.code));
        return json && json.data;
      },
      taskIdOf: data => data && (data.taskId || data.task_id),

      parseStatus(data) {
        const status = (data && data.status) || '';
        const r = data && data.response;
        const list = (r && (r.sunoData || r.data)) || [];
        const tracks = (Array.isArray(list) ? list : []).map(t => ({
          id: t.id || t.audioId || t.audio_url || t.audioUrl,
          title: t.title || '',
          tags: t.tags || '',
          image: t.image_url || t.imageUrl || '',
          duration: t.duration || null,
          finalUrl: t.audio_url || t.audioUrl || '',
          streamUrl: t.stream_url || t.stream_audio_url || t.streamAudioUrl || t.source_stream_audio_url || t.sourceStreamAudioUrl || ''
        }));
        if (['CREATE_TASK_FAILED', 'GENERATE_AUDIO_FAILED', 'SENSITIVE_WORD_ERROR'].indexOf(status) >= 0) {
          return { tracks, error: data.errorMessage || status };
        }
        const done = status === 'SUCCESS' || (status === 'CALLBACK_EXCEPTION' && tracks.length > 0);
        return { tracks, done, label: status };
      }
    }
  };

  // Suno 直接接続時の完了通知先。未設定なら、公開中のサイト（https）なら自分のサイト、
  // ローカルで開いている時は予約ドメイン example.com を入れておく（受け取りは不要）
  function sunoCallbackUrl(s) {
    if (s.callbackUrl) return s.callbackUrl;
    if (location.protocol === 'https:') return location.origin + '/suno-callback';
    return 'https://example.com/suno-callback';
  }

  // ===== 設定 =====
  function loadSettings() {
    try {
      let saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) {
        // 以前の版（Suno のみ）の設定を引き継ぐ。プロバイダーは新しい既定の Mureka にする
        const old = JSON.parse(localStorage.getItem(OLD_STORAGE_KEY) || 'null');
        if (old) return Object.assign({}, DEFAULTS, old, { provider: DEFAULTS.provider });
      }
      return Object.assign({}, DEFAULTS, JSON.parse(saved || '{}'));
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveSettings(s) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) { /* プライベートモード等 */ }
  }

  // ===== 振動の集計 =====
  const stats = {
    samples: [],   // { t, speed, x, y, z }  x,y,z は重力を除いた加速度
    events: [],    // { t, speed }  振動検知（しきい値超え）

    pushSample(t, speed, x, y, z) {
      this.samples.push({ t, speed, x, y, z });
      this.prune(t);
    },
    pushEvent(t, speed) {
      this.events.push({ t, speed });
      this.prune(t);
    },
    prune(now) {
      const cut = now - CONFIG.windowMs;
      let i = 0;
      while (i < this.samples.length && this.samples[i].t < cut) i++;
      if (i > 0) this.samples.splice(0, i);
      let j = 0;
      while (j < this.events.length && this.events[j].t < cut) j++;
      if (j > 0) this.events.splice(0, j);
    },

    summary(now) {
      this.prune(now);
      const n = this.samples.length;
      let sum = 0, peak = 0;
      for (const s of this.samples) { sum += s.speed; if (s.speed > peak) peak = s.speed; }
      for (const e of this.events) { if (e.speed > peak) peak = e.speed; }
      const span = n > 1 ? (this.samples[n - 1].t - this.samples[0].t) : 0;
      // 集計が短いうちは 1 分あたりに換算しすぎないよう、最低 20 秒として扱う
      const minutes = Math.max(span, 20000) / 60000;
      return {
        seconds: Math.round(span / 1000),
        avgSpeed: n ? sum / n : 0,
        peakSpeed: peak,
        events: this.events.length,
        eventsPerMin: this.events.length / minutes,
        hz: this.estimateHz(now)
      };
    },

    // 揺れの周波数：分散が最大の軸のゼロ交差回数から推定（devicemotion は約60Hzなので最大約30Hz）
    estimateHz(now) {
      const recent = this.samples.filter(s => s.t >= now - CONFIG.hzWindowMs);
      if (recent.length < 30) return null;
      let best = null, bestVar = 0;
      for (const axis of ['x', 'y', 'z']) {
        let m = 0;
        for (const s of recent) m += s[axis];
        m /= recent.length;
        let v = 0;
        for (const s of recent) v += (s[axis] - m) * (s[axis] - m);
        v /= recent.length;
        if (v > bestVar) { bestVar = v; best = { axis, mean: m }; }
      }
      if (!best || bestVar < 1e-4) return null;
      const dead = Math.sqrt(bestVar) * 0.2;  // 小さなノイズで数えすぎないための不感帯
      let sign = 0, crossings = 0;
      for (const s of recent) {
        const d = s[best.axis] - best.mean;
        const sg = d > dead ? 1 : (d < -dead ? -1 : 0);
        if (sg !== 0) {
          if (sign !== 0 && sg !== sign) crossings++;
          sign = sg;
        }
      }
      const sec = (recent[recent.length - 1].t - recent[0].t) / 1000;
      return sec > 0 ? (crossings / 2) / sec : null;
    }
  };

  // ===== 振動 → 曲の設計 =====
  function buildPlan(sum, threshold, s) {
    const thr = threshold || 0.6;
    const avgPart = clamp(sum.avgSpeed / (thr * CONFIG.avgFullScale), 0, 1);
    const peakPart = clamp(sum.peakSpeed / (thr * CONFIG.peakFullScale), 0, 1);
    const energy = clamp(0.6 * avgPart + 0.4 * peakPart, 0, 1);                  // 大きさ
    const freqNorm = clamp(sum.eventsPerMin / CONFIG.eventsFullScale, 0, 1);       // 頻度
    const bpm = Math.round(CONFIG.bpmMin + freqNorm * (CONFIG.bpmMax - CONFIG.bpmMin));
    const bandIndex = energy < 0.34 ? 0 : (energy < 0.67 ? 1 : 2);
    const band = ENERGY_BANDS[bandIndex];
    const genre = GENRES[s.genre] || GENRES.auto;

    let texture = '';
    if (sum.hz != null) {
      if (sum.hz < 5) texture = 'deep rumbling sub bass, slow swells';
      else if (sum.hz < 12) texture = 'punchy bassline, steady groove';
      else texture = 'rapid hi-hats, buzzing synth arpeggios';
    }

    const parts = [];
    if (s.provider === 'mureka' || s.instrumental) parts.push('Instrumental, no vocals');
    parts.push(genre.styles[bandIndex], bpm + ' BPM');
    if (texture) parts.push(texture);
    parts.push(band.mood, 'motorcycle ride');
    const style = parts.join(', ');

    const d = new Date();
    const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const title = ('Vibe Ride ' + hhmm + ' ' + band.label + ' ' + bpm + 'BPM').slice(0, 80);

    return { energy, freqNorm, bpm, band: band.name, bandLabel: band.label, hz: sum.hz, style, title };
  }

  // ===== API 呼び出し（プロキシ優先、なければ直接） =====
  function provider(s) { return PROVIDERS[s.provider] || PROVIDERS.mureka; }

  function connection(s) {
    if (s.proxyUrl) return 'proxy';
    if (provider(s).hasKey(s)) return 'direct';
    return null;
  }

  function errorMessage(json, res) {
    if (json) {
      if (json.error && typeof json.error === 'object' && json.error.message) return json.error.message;
      if (typeof json.error === 'string') return json.error;
      if (json.msg) return json.msg;
      if (json.message) return json.message;
    }
    return 'HTTP ' + res.status;
  }

  async function apiFetch(kind, s, arg) {
    const mode = connection(s);
    if (!mode) throw new Error(provider(s).label + ' の接続先が未設定です（⚙ から設定）');
    let url, init;
    if (mode === 'proxy') {
      const base = s.proxyUrl.replace(/\/+$/, '');
      const headers = {};
      if (s.appToken) headers['X-App-Token'] = s.appToken;
      const p = 'provider=' + encodeURIComponent(s.provider);
      if (kind === 'generate') {
        url = base + '/generate?' + p;
        headers['Content-Type'] = 'application/json';
        init = { method: 'POST', headers, body: JSON.stringify(arg) };
      } else {
        url = base + '/status?' + p + '&taskId=' + encodeURIComponent(arg);
        init = { method: 'GET', headers };
      }
    } else {
      [url, init] = provider(s).directRequest(kind, s, arg);
    }
    const res = await fetch(url, init);
    let json = null;
    try { json = await res.json(); } catch (e) { /* 本文がJSONでない */ }
    if (!res.ok || !json) throw new Error(errorMessage(json, res));
    return provider(s).unwrap(json);
  }

  // ===== 再生 =====
  let audioEl = null;
  let silentUrl = null;
  const player = {
    current: null,
    queue: [],
    pausedForWarning: false,
    needsTap: false
  };

  function makeSilentWav() {
    const rate = 8000, n = 800;                     // 0.1 秒の無音
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
    v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  function ensureAudio() {
    if (audioEl) return audioEl;
    audioEl = new Audio();
    audioEl.preload = 'auto';
    audioEl.setAttribute('playsinline', '');
    audioEl.addEventListener('ended', () => { if (player.current) playNext(); });
    audioEl.addEventListener('error', onAudioError);
    audioEl.addEventListener('playing', () => { player.needsTap = false; emit(); });
    return audioEl;
  }

  function onAudioError() {
    const t = player.current;
    if (!t) return;
    // ストリーミングURLで失敗し、完成版URLがあればそちらで再試行
    if (t.playing === 'stream' && t.finalUrl) {
      startTrack(t, 'final');
      return;
    }
    console.warn('曲の再生に失敗:', t.title);
    playNext();
  }

  function startTrack(t, which) {
    const el = ensureAudio();
    const url = which === 'stream' ? t.streamUrl : t.finalUrl;
    t.playing = which;
    player.current = t;
    el.src = url;
    const p = el.play();
    if (p && p.catch) {
      p.catch(err => {
        if (err && err.name === 'NotAllowedError') {
          player.needsTap = true;   // iOS: ユーザー操作が必要（画面の▶で再開）
          emit();
        } else if (err && err.name !== 'AbortError') {
          console.warn('play() 失敗:', err);
        }
      });
    }
    state.phase = 'playing';
    emit();
  }

  function playTrack(t) {
    // 完成版があれば完成版、なければストリーミングで「届き次第」再生
    if (t.finalUrl) startTrack(t, 'final');
    else startTrack(t, 'stream');
  }

  function playNext() {
    const next = player.queue.shift();
    if (next) { playTrack(next); return; }
    player.current = null;
    if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); }
    state.phase = state.inFlight ? 'generating' : (settings.enabled ? 'idle' : 'off');
    emit();
  }

  function deliver(track) {
    const replace = settings.switchMode === 'immediate' || !player.current;
    // すぐ切り替えるモードでは、前の振動から作った待ち曲は捨てて最新の振動の曲を優先
    if (settings.switchMode === 'immediate') player.queue = [];
    if (replace && !player.pausedForWarning) {
      playTrack(track);
    } else if (replace && player.pausedForWarning) {
      // 警告中に届いた曲は、警告が終わってから先頭で再生
      player.queue.unshift(track);
      player.current = null;
      if (audioEl) audioEl.pause();
    } else {
      player.queue.push(track);
      emit();
    }
  }

  // ===== 生成タスク =====
  const state = {
    phase: 'off',        // off | idle | generating | playing | error
    message: '',
    inFlight: null,      // { taskId, startedAt, plan, delivered:Set, gen, provider }
    lastRequestAt: 0,
    count: 0,
    lastPlan: null,
    lastSummary: null,
    lastError: ''
  };
  let settings = loadSettings();
  let threshold = 0.6;
  let listeners = [];
  let pollTimer = null;
  let generation = 0;  // 無効化したタスクの結果を捨てるための世代番号

  function emit() {
    const snap = getState();
    listeners.forEach(fn => { try { fn(snap); } catch (e) { console.warn(e); } });
  }

  function getState() {
    return {
      phase: state.phase,
      message: state.message,
      enabled: settings.enabled,
      provider: settings.provider,
      providerLabel: provider(settings).label,
      connection: connection(settings),
      generating: !!state.inFlight,
      generatingFor: state.inFlight ? Math.round((Date.now() - state.inFlight.startedAt) / 1000) : 0,
      track: player.current ? { title: player.current.title, tags: player.current.tags, mode: player.current.playing } : null,
      queued: player.queue.length,
      needsTap: player.needsTap,
      pausedForWarning: player.pausedForWarning,
      count: state.count,
      max: settings.maxPerRide,
      cooldownLeft: Math.max(0, Math.ceil((state.lastRequestAt + settings.cooldownSec * 1000 - Date.now()) / 1000)),
      plan: state.lastPlan,
      summary: stats.summary(performance.now()),
      lastError: state.lastError
    };
  }

  function canGenerate(force) {
    if (!settings.enabled) return 'off';
    if (!connection(settings)) return 'no-connection';
    if (state.inFlight) return 'in-flight';
    if (state.count >= settings.maxPerRide) return 'limit';
    if (!force && state.lastRequestAt && Date.now() - state.lastRequestAt < settings.cooldownSec * 1000) return 'cooldown';
    if (!force && settings.switchMode === 'queue' && player.queue.length > 0) return 'queued';
    return null;
  }

  async function generate(force) {
    const blocked = canGenerate(force);
    if (blocked) return blocked;

    const s = settings;
    const prov = provider(s);
    const sum = stats.summary(performance.now());
    const plan = buildPlan(sum, threshold, s);
    const body = prov.buildBody(plan, s);
    const gen = ++generation;
    state.lastSummary = sum;
    state.lastPlan = plan;
    state.lastRequestAt = Date.now();
    state.count++;
    state.inFlight = { taskId: null, startedAt: Date.now(), plan, delivered: new Set(), gen, settings: s };
    state.lastError = '';
    if (!player.current) state.phase = 'generating';
    state.message = '曲を生成中…';
    emit();

    try {
      const data = await apiFetch('generate', s, body);
      if (gen !== generation) return 'cancelled';
      const taskId = prov.taskIdOf(data);
      if (!taskId) throw new Error('タスクIDが返りませんでした');
      state.inFlight.taskId = taskId;
      schedulePoll(gen, 1500);
    } catch (e) {
      if (gen !== generation) return 'cancelled';
      state.count = Math.max(0, state.count - 1);  // 依頼自体が通らなかった分は上限に数えない
      fail(e);
      return 'failed';
    }
    return 'started';
  }

  function schedulePoll(gen, delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => poll(gen), delay);
  }

  async function poll(gen) {
    const task = state.inFlight;
    if (!task || gen !== generation) return;
    if (Date.now() - task.startedAt > CONFIG.timeoutMs) {
      fail(new Error('生成がタイムアウトしました'));
      return;
    }
    const s = task.settings;   // 依頼した時の作曲AI・接続先で確認する
    let data;
    try {
      data = await apiFetch('status', s, task.taskId);
    } catch (e) {
      if (gen !== generation) return;
      // 一時的な通信エラーは続けて再試行（走行中は電波が途切れやすい）
      console.warn('状況確認に失敗（再試行します）:', e.message);
      schedulePoll(gen, CONFIG.pollMs * 2);
      return;
    }
    if (gen !== generation) return;

    const r = provider(s).parseStatus(data, task.plan);
    for (const t of r.tracks) {
      if (task.delivered.has(t.id)) continue;
      if (!t.finalUrl && !t.streamUrl) continue;
      task.delivered.add(t.id);
      if (task.delivered.size === 1) deliver(t);   // 1曲目: 届き次第すぐ再生
      else { player.queue.push(t); emit(); }        // 2曲目以降: 続けて再生
    }
    // 完成版URLが届いたら、ストリーミングで渡した曲にも控えておく（ストリームが切れた時の再試行用）
    for (const t of r.tracks) {
      if (!t.finalUrl) continue;
      for (const held of [player.current].concat(player.queue)) {
        if (held && held.id === t.id && !held.finalUrl) held.finalUrl = t.finalUrl;
      }
    }

    if (r.error) {
      fail(new Error(r.error));
      return;
    }
    if (r.done) {
      state.inFlight = null;
      state.message = '';
      if (!player.current) state.phase = 'idle';
      emit();
      return;
    }
    state.message = r.label ? '曲を生成中…（' + r.label + '）' : '曲を生成中…';
    emit();
    schedulePoll(gen, CONFIG.pollMs);
  }

  function fail(err) {
    console.warn('作曲エラー:', err);
    state.inFlight = null;
    state.lastError = err && err.message ? err.message : String(err);
    state.message = '';
    if (!player.current) state.phase = 'error';
    emit();
  }

  function cancel() {
    generation++;
    clearTimeout(pollTimer);
    state.inFlight = null;
  }

  // ===== 公開API =====
  const VibeMusic = {
    config: CONFIG,
    genres: GENRES,
    providers: PROVIDERS,

    getSettings() { return Object.assign({}, settings); },
    updateSettings(patch) {
      settings = Object.assign({}, settings, patch);
      saveSettings(settings);
      if (!settings.enabled) this.stop();
      else if (state.phase === 'off') state.phase = 'idle';
      emit();
    },
    setEnabled(on) { this.updateSettings({ enabled: !!on }); if (on) this.unlock(); },
    setThreshold(v) { if (v > 0) threshold = v; },
    onUpdate(fn) { listeners.push(fn); fn(getState()); return () => { listeners = listeners.filter(f => f !== fn); }; },
    getState,

    // 今の振動で作曲したらどうなるか（画面表示用）
    previewPlan() { return buildPlan(stats.summary(performance.now()), threshold, settings); },

    // index.html の onMotion から毎サンプル
    pushSample(speed, x, y, z) { stats.pushSample(performance.now(), speed, x || 0, y || 0, z || 0); },

    // 振動検知（しきい値超え）のたびに呼ぶ → 条件を満たせば作曲を依頼
    onDetection(speed) {
      stats.pushEvent(performance.now(), speed);
      return generate(false);
    },

    // 手動生成（クールダウンを無視。生成中・上限は守る）
    generateNow() { return generate(true); },

    // ユーザー操作中に呼んで、後から自動再生できるようにする（iOS Safari 対策）
    unlock() {
      const el = ensureAudio();
      if (player.current) {
        if (el.paused && !player.pausedForWarning) el.play().catch(() => {});
        return;
      }
      if (!silentUrl) silentUrl = makeSilentWav();
      el.src = silentUrl;
      const p = el.play();
      if (p && p.then) p.then(() => { if (!player.current) el.pause(); }).catch(() => {});
    },

    // 画面の ▶ から（自動再生がブロックされた時）
    resume() {
      if (player.current && audioEl) {
        audioEl.play().catch(() => {});
      }
    },

    skip() { playNext(); },

    stop() {
      cancel();
      player.queue = [];
      player.current = null;
      player.pausedForWarning = false;
      if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); }
      state.phase = settings.enabled ? 'idle' : 'off';
      emit();
    },

    // 音声警告の間は一時停止（ヘルメット内でも警告をはっきり聞かせるため）
    pauseForWarning() {
      if (player.pausedForWarning) return;
      player.pausedForWarning = true;
      if (audioEl && player.current && !audioEl.paused) audioEl.pause();
      emit();
    },
    resumeAfterWarning() {
      if (!player.pausedForWarning) return;
      player.pausedForWarning = false;
      if (player.current && audioEl) {
        audioEl.play().catch(() => { player.needsTap = true; emit(); });
      } else if (player.queue.length) {
        playNext();
      }
      emit();
    },

    // テスト・デバッグ用
    _internals: { stats, buildPlan, player, state }
  };

  if (settings.enabled) state.phase = 'idle';
  window.VibeMusic = VibeMusic;
})();
