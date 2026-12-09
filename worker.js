/**
 * 作曲AI プロキシ（Cloudflare Workers）
 *
 * ブラウザ（index.html）に API キーを置かずに作曲AIを呼ぶための中継です。
 *   POST /generate?provider=mureka          → {MUREKA_API_BASE}/v1/instrumental/generate
 *   GET  /status?provider=mureka&taskId=... → {MUREKA_API_BASE}/v1/instrumental/query/{taskId}
 *   POST /generate?provider=suno            → {SUNO_API_BASE}/api/v1/generate
 *   GET  /status?provider=suno&taskId=...   → {SUNO_API_BASE}/api/v1/generate/record-info
 *   POST /callback                          → Suno からの完了通知を受けるだけ（アプリはポーリング）
 *
 * 環境変数（使う方のキーだけ設定すればOK）
 *   MUREKA_API_KEY  (secret)  Mureka の API キー
 *   SUNO_API_KEY    (secret)  Suno 互換 API のキー
 *   APP_TOKEN       (secret, 推奨)  設定すると X-App-Token ヘッダーの一致が必要になる
 *   MUREKA_API_BASE (任意)  既定 https://api.mureka.ai
 *   SUNO_API_BASE   (任意)  既定 https://api.sunoapi.org
 *   ALLOWED_ORIGINS (任意)  カンマ区切り。例 "https://your-app.web.app,http://localhost:8080"
 */

// アプリから受け付ける項目だけを転送する（音声アップロード系などは通さない）
const PROVIDERS = {
  mureka: {
    keyName: 'MUREKA_API_KEY',
    base: env => env.MUREKA_API_BASE || 'https://api.mureka.ai',
    allowed: ['model', 'prompt', 'n', 'duration', 'stream'],
    generatePath: () => '/v1/instrumental/generate',
    statusPath: id => '/v1/instrumental/query/' + encodeURIComponent(id),
    addCallback: false
  },
  suno: {
    keyName: 'SUNO_API_KEY',
    base: env => env.SUNO_API_BASE || 'https://api.sunoapi.org',
    allowed: ['customMode', 'instrumental', 'model', 'prompt', 'style', 'title', 'lyrics',
      'negativeTags', 'styleWeight', 'weirdnessConstraint', 'duration', 'vocalGender'],
    generatePath: () => '/api/v1/generate',
    statusPath: id => '/api/v1/generate/record-info?taskId=' + encodeURIComponent(id),
    addCallback: true
  }
};

function parseOrigins(v) {
  return (v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function corsHeaders(origin, allowed) {
  const allowOrigin = allowed.length === 0 ? '*' : (allowed.includes(origin) ? origin : 'null');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers)
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = parseOrigins(env.ALLOWED_ORIGINS);
    const cors = corsHeaders(origin, allowed);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // Suno からの通知（サーバー間通信なので Origin・トークン確認の対象外）
    if (url.pathname === '/callback') {
      return json({ code: 200, msg: 'ok' }, 200, {});
    }

    if (allowed.length && !allowed.includes(origin)) {
      return json({ code: 403, msg: 'この Origin からは使えません' }, 403, cors);
    }
    if (env.APP_TOKEN && request.headers.get('X-App-Token') !== env.APP_TOKEN) {
      return json({ code: 401, msg: 'アプリトークンが違います' }, 401, cors);
    }

    const providerName = url.searchParams.get('provider') || 'mureka';
    const p = PROVIDERS[providerName];
    if (!p) {
      return json({ code: 400, msg: '未対応の provider です: ' + providerName }, 400, cors);
    }
    const apiKey = env[p.keyName];
    if (!apiKey) {
      return json({ code: 500, msg: 'プロキシに ' + p.keyName + ' が設定されていません' }, 500, cors);
    }

    const base = p.base(env).replace(/\/+$/, '');
    const auth = { Authorization: 'Bearer ' + apiKey };
    let upstream;

    if (url.pathname === '/generate' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ code: 400, msg: 'JSON を読めません' }, 400, cors);
      }
      const forward = {};
      for (const k of p.allowed) {
        if (body && body[k] !== undefined) forward[k] = body[k];
      }
      if (p.addCallback) forward.callBackUrl = url.origin + '/callback';
      upstream = await fetch(base + p.generatePath(), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
        body: JSON.stringify(forward)
      });
    } else if (url.pathname === '/status' && request.method === 'GET') {
      const taskId = url.searchParams.get('taskId') || '';
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) {
        return json({ code: 400, msg: 'taskId が不正です' }, 400, cors);
      }
      upstream = await fetch(base + p.statusPath(taskId), { method: 'GET', headers: auth });
    } else {
      return json({ code: 404, msg: 'not found' }, 404, cors);
    }

    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors)
    });
  }
};
