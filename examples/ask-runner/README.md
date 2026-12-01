# ask-runner Example

`ask-runner` is a public Runner-powered HTTP service that answers BlueLibs Runner questions from the repository's `readmes/COMPACT_GUIDE.md`.

It demonstrates:

- a cached docs prompt resource
- a dedicated OpenAI task
- bounded in-memory budget and rate-limit state
- public `GET /?query=...` markdown responses
- public `GET /stream?query=...` streaming markdown responses
- public `GET /stream-html?query=...` browser page that live-renders streamed markdown as HTML
- admin controls for stopping or resuming answering for the current day
- prompt-cache aware usage accounting with separate cached-input pricing
- a concurrency cap and bounded wait queue for OpenAI calls using Runner's `Semaphore`

## Endpoints

- `GET /?query=...` -> returns `text/markdown`
- `GET /stream?query=...` -> streams `text/markdown`
- `GET /stream-html?query=...` -> returns `text/html` and renders the `/stream` response live in the browser
- `GET /health` -> returns JSON health and budget snapshot
- `POST /admin/stop-for-day` -> requires `x-admin-secret`
- `POST /admin/resume` -> requires `x-admin-secret`
- `GET /admin/budget` -> requires `x-admin-secret`

## Environment

Start from `.env.example`.

Important knobs:

- `MAXIMUM_DAILY_BUDGET` sets the per-process daily admission budget in USD
- `ASK_RUNNER_RATE_LIMIT_PER_MINUTE`: per-IP minute limit
- `ASK_RUNNER_RATE_LIMIT_PER_HOUR`: per-IP hour limit
- `ASK_RUNNER_RATE_LIMIT_PER_DAY`: per-IP day limit
- `ASK_RUNNER_MAX_CONCURRENT_OPENAI_CALLS`: max simultaneous OpenAI calls
- `ASK_RUNNER_MAX_OUTPUT_TOKENS`: conservative cap used for both OpenAI and preflight budget estimation
- `ASK_RUNNER_TRUST_PROXY` defaults to false. Set a trusted proxy address, CIDR,
  or hop count only when the proxy sanitizes forwarded headers and direct access
  to the app is blocked.
- Set `ASK_RUNNER_PRICE_INPUT_PER_1M`, `ASK_RUNNER_PRICE_CACHED_INPUT_PER_1M`,
  and `ASK_RUNNER_PRICE_OUTPUT_PER_1M` when you change the model, service tier,
  or API endpoint. Use rates that cover the most expensive tier your
  configuration can use.

The ledger reserves cost before sending a request, using the configured pricing,
a conservative input estimate, and the maximum output allowance. It reconciles
against reported usage and charges the reservation when usage is unavailable.
Provider requests are sent once. A disconnect or the shared 45-second deadline
cancels waiting or in-flight work. The budget resets on process restart and
depends on configuring the prices for your model and service tier. The bundled
GPT-5.4 Priority rates cover short-context requests. The app rejects larger
prompts before sending them. Remove old template price overrides to use the
bundled rates. [OpenAI Fast mode pricing](https://openai.com/api-fast-mode/)

## Run

```bash
npm install
cp .env.example .env
```

Set `OPENAI_API_KEY` and a unique `ASK_RUNNER_ADMIN_SECRET` of at least 32 characters in `.env`,
then run `npm run dev`. Generate the admin secret with `openssl rand -hex 32`.
