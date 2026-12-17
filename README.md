# google-health-mcp

A personal remote MCP server on Cloudflare Workers (free plan). Claude can use it to read Fitbit data from the [Google Health API](https://developers.google.com/health). The data is read-only, and only allowlisted Google accounts can sign in.

It is based on Cloudflare's [`remote-mcp-google-oauth`](https://github.com/cloudflare/ai/tree/main/demos/remote-mcp-google-oauth) template, which uses `workers-oauth-provider`, `createMcpHandler` and KV.

- **Transport:** Streamable HTTP at `/mcp`
- **Auth:** The Worker is the OAuth server for MCP clients and an OAuth client of Google. Sign-in completes only if the Google email is verified and listed in `EMAIL_ALLOWLIST`. The Worker also checks the allowlist again on every `/mcp` request.
- **Google scopes:** `openid email`, used for the allowlist, plus these `googlehealth.<name>.readonly` scopes: `activity_and_fitness`, `health_metrics_and_measurements`, `sleep`, `ecg`, `irn`, `location`, `mindfulness`, `nutrition`, `profile`, `settings`. The list is in `src/utils.ts`. After changing it, disconnect and reconnect so Google asks for consent again.
- **Tokens:** The Worker requests offline access, so it can refresh Google access tokens on its own. It caches them in KV for about an hour.

## Tools

All tools return compact JSON. Dates use `YYYY-MM-DD`, and ranges include both ends.

| Tool | Google data type / method | Max range |
|---|---|---|
| `get_sleep(start_date, end_date)` | `sleep` · list, filtered on `civil_end_time` (local wake date) | 90 d |
| `get_hrv(start_date, end_date)` | `daily-heart-rate-variability` · list | 90 d |
| `get_resting_hr(start_date, end_date)` | `daily-resting-heart-rate` · list | 90 d |
| `get_heart_rate(start_date, end_date)` | `heart-rate` · `dailyRollUp` (daily min, avg and max) | 14 d (API limit) |
| `get_daily_summary(date)` | The above, plus `daily-oxygen-saturation`, `daily-respiratory-rate`, and rollups of `steps`, `distance`, `total-calories` and `active-zone-minutes` | 1 d |
| `get_health_data(data_type, start_date, end_date, mode?, limit?)` | Any type in `src/data-types.ts`. `daily` uses `dailyRollUp`, `points` uses list | 90 d (daily: 14 d for `heart-rate`, `active-minutes`, `total-calories`, `calories-in-heart-rate-zone`) |
| `get_exercise_route(exercise_id, max_points?)` | `exportExerciseTcx`, reduced to evenly spaced GPS points | 1 exercise |
| `get_profile()` | Profile, settings, paired devices, irregular rhythm enrollment | n/a |

ECG waveforms, heartbeat-level data and device MAC addresses are left out of the output.

`symptoms`, `moods`, `menstrual-period` and `ovulation-test` are not available. Google's API rejects reads for them, so their scopes are not requested.

In `get_daily_summary`, a section that fails, for example because the device doesn't record that metric, appears under `errors`. The other sections are still returned.

## ⚠️ Testing-mode tokens expire every 7 days

The Google OAuth app is in **Testing** mode, so Google revokes its refresh tokens **7 days** after sign-in. After that, tool calls fail with *"Google token refresh failed… reconnect"*. To fix it:

- **Claude:** Settings → Connectors → this server → Disconnect, then Connect and sign in again.
- **MCP Inspector:** clear the OAuth state and connect again.

This happens every week. It stops only if you publish the OAuth app to Production, which needs Google verification for these scopes.

## Local development

You need Node ≥ 22.19, because Wrangler 4 requires it. Run `nvm use` to pick up `.nvmrc`.

```bash
npm install
cp .dev.vars.example .dev.vars     # then fill it in (gitignored)
npm run dev                        # http://localhost:8788
npx @modelcontextprotocol/inspector@latest
```

In Inspector, choose the **Streamable HTTP** transport, enter `http://localhost:8788/mcp`, and click **Connect**. Then sign in with Google and run the tools.

Your Google OAuth client needs this redirect URI for local development: `http://localhost:8788/callback`.

## Deploy / redeploy

First-time setup:

```bash
npx wrangler login
npx wrangler kv namespace create OAUTH_KV        # paste the id into wrangler.jsonc
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put COOKIE_ENCRYPTION_KEY    # openssl rand -hex 32
npx wrangler secret put EMAIL_ALLOWLIST          # your Google email
npm run deploy
```

After the first deploy, finish setup:

1. Set `vars.MCP_RESOURCE` in `wrangler.jsonc` to `https://google-health-mcp.<subdomain>.workers.dev/mcp`, then run `npm run deploy` again.
2. In Google Cloud → Credentials → your OAuth client, add this redirect URI: `https://google-health-mcp.<subdomain>.workers.dev/callback`

To redeploy after code changes:

```bash
nvm use && npm install && npm run type-check && npm run deploy
```

Secrets stay set between deploys. To change one, run `npx wrangler secret put <NAME>` again. To see live logs, run `npx wrangler tail`.

## Connect Claude

In Claude, go to Settings → Connectors → **Add custom connector**. Enter `https://google-health-mcp.<subdomain>.workers.dev/mcp`, then sign in with your allowlisted Google account.

## Secrets

Secrets never go in git. Locally they live in `.dev.vars`, which is gitignored. For the deployed Worker, set them with `wrangler secret put`. `wrangler.jsonc` contains only non-secret configuration.
