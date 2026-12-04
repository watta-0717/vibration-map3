# music-proxy（Cloudflare Workers）

アプリ（index.html）から作曲AI（Mureka / Suno）を呼ぶときに、API キーをブラウザに置かないための中継です。
Cloudflare の無料プランで動きます。

## デプロイ

```bash
cd music-proxy
npx wrangler login
npx wrangler secret put MUREKA_API_KEY   # Mureka の API キー（platform.mureka.ai で作成）
npx wrangler secret put APP_TOKEN        # 任意の合言葉（推奨。アプリの⚙にも同じ値を入れる）
# Suno も使う場合だけ
# npx wrangler secret put SUNO_API_KEY
npx wrangler deploy
```

`wrangler.toml` の `ALLOWED_ORIGINS` に、アプリを公開している URL（例 `https://xxxx.web.app`）を入れておくと、
他のサイトからこのプロキシを使われにくくなります。

デプロイ後に表示される `https://music-proxy.<アカウント>.workers.dev` を、アプリの
「🎵 → ⚙ → プロキシURL」に入れて保存します。

## エンドポイント

| メソッド | パス | 中継先 |
|---|---|---|
| POST | `/generate?provider=mureka` | `{MUREKA_API_BASE}/v1/instrumental/generate` |
| GET | `/status?provider=mureka&taskId=...` | `{MUREKA_API_BASE}/v1/instrumental/query/{taskId}` |
| POST | `/generate?provider=suno` | `{SUNO_API_BASE}/api/v1/generate` |
| GET | `/status?provider=suno&taskId=...` | `{SUNO_API_BASE}/api/v1/generate/record-info` |
| POST | `/callback` | Suno からの完了通知を受けるだけ（アプリはポーリング） |
