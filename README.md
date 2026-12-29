<div align="center">

# TinyWebUI

<a href="https://tinysuite.dev">
  <img src="assets/tinywebui-full-logo.png" alt="TinyWebUI" width="240" />
</a>

**A small, local-first chat workspace for any OpenAI-compatible model, with MCP tools.**

Part of [TinySuite](https://tinysuite.dev). Comes with [TinySearch](https://github.com/TinySuiteHQ/TinySearch) and [TinyContext](https://github.com/TinySuiteHQ/TinyContext) already connected.

[![Website](https://img.shields.io/badge/tinysuite.dev-home-000000?logo=googlechrome&logoColor=white)](https://tinysuite.dev)
[![npm version](https://img.shields.io/npm/v/tinywebui.svg)](https://www.npmjs.com/package/tinywebui)
[![npm downloads](https://img.shields.io/npm/dm/tinywebui.svg?label=downloads%2Fmonth)](https://www.npmjs.com/package/tinywebui)
[![Tests](https://github.com/TinySuiteHQ/TinyWebUI/actions/workflows/test.yml/badge.svg)](https://github.com/TinySuiteHQ/TinyWebUI/actions/workflows/test.yml)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Node ≥ 22.13](https://img.shields.io/badge/node-%E2%89%A5%2022.13-339933.svg)](https://nodejs.org)
[![Release](https://img.shields.io/github/v/release/TinySuiteHQ/TinyWebUI?label=release)](https://github.com/TinySuiteHQ/TinyWebUI/releases)
[![Last Commit](https://img.shields.io/github/last-commit/TinySuiteHQ/TinyWebUI)](https://github.com/TinySuiteHQ/TinyWebUI/commits/main)
[![Discord](https://img.shields.io/badge/Discord-Join%20community-5865F2?logo=discord&logoColor=white)](https://discord.gg/mFFKF9bf5e)
![MCP Client](https://img.shields.io/badge/MCP-client-blue)

<img src="docs/demo.webp" width="760" alt="TinyWebUI in 30 seconds: npx tinywebui starts a fresh instance, the admin is created and a model endpoint connected, a question is answered with live web search, and Tiny, the built-in assistant, switches a Wikipedia page to German in a real browser, shown live in its thread">

<sub>A real first run with DeepSeek V4.1 Flash through OpenRouter, sped up. <a href="https://tinysuite.dev/products/tinywebui/">Watch the full two-minute walkthrough</a>.</sub>

**[Read the documentation → tinysuite.dev/docs/tinywebui](https://tinysuite.dev/docs/tinywebui/)**

</div>

---

## About this fork

This is [jnccd/TinyWebUI](https://github.com/jnccd/TinyWebUI), a personal fork of [TinyWebUI](https://github.com/TinySuiteHQ/TinyWebUI), not an official TinySuite release. It is focused on local llama.cpp/Strata models and personal MCP tool servers. It keeps the upstream local-first design — one SQLite file, no hosted backend — and adds:

- **Model discovery and context budgets.** Discover models reads the endpoint's model listing — `/v1/models` first for a bare connector URL, with the root `/models` as a fallback for older local runtimes, plus llama.cpp's `/props` when needed — adds each hosted model with its served context window and a max-output cap, and uses that window for target-based compaction. A later discovery removes entries it added that the endpoint no longer lists; models you added by hand stay.
- **Provider heartbeat and automatic discovery.** Every few seconds the server checks each configured model endpoint with its free model listing, never a completion, so paid providers are not charged tokens. Provider cards show Connected or Offline. A startup, a provider coming back online, or a changed model list runs the same Discover merge automatically. The normal CLI start enables this; set the top-level option `providerWatch: false` in `tinywebui.config.js` to turn it off.
- **Endpoint layouts that follow the engine.** A connector URL with only an origin (`http://localhost:8080`) works with both llama.cpp and Strata: chat tries the standard `/v1/chat/completions` first and falls back to `/chat/completions` when a server only has the root path, remembering the working layout. Switching engines on the same port needs no URL edit.
- **Bundled lookups run together.** The bundled TinySearch `search`, `scrape_urls` and `get_current_datetime` calls and TinyContext's recall/list/get calls may run alongside each other instead of one after another. Their installs do not advertise MCP's parallel hint yet, so TinyWebUI supplies it for its own packages; writes, stateful browser tools and anything not explicitly allowed to overlap keep the batch sequential, and every call still asks for approval when its policy says so.
- **Provider session cap.** A connection's **Max concurrent sessions** holds a slot for a whole chat turn, tool rounds and title included, so only that many chats use the provider at once. Others wait before their first model request; this keeps a local server's small prompt cache on the same few chats instead of evicting every chat between rounds. Set `maxConcurrentSessions` on each connector (or at the top level for the default connection); 0 or blank is unlimited. Strata often does best with 2. A chat queued for a slot shows a still yellow dot in the sidebar; one the model is working on pulses.
- **Live generation phases.** While a model request runs, the status shows **Waiting for connection**, then **Reading** while the provider processes the prompt, then **Drafting**, with an estimated live `tk/s` under it. OpenAI-compatible streams do not publish a phase or live token counts, so the phases are inferred from the response lifecycle and the rate is estimated until the final exact speed lands in the usage line.
- **Extra MCP config files.** Additional Claude-Desktop-shaped `mcp.json` files can be merged after the current server list, keeping the existing tools. A duplicate server name keeps the entry in `mcp.json`. In the Tools menu, all servers imported from one file share a single group.
- **Per-model MCP servers.** A model entry can list the MCP servers it is offered, by their `mcp.json` name; built-in tools always stay. Leaving the list unset keeps every connected server, and an empty list keeps none. Extra `mcpFiles` are merged before that scoping, so a model can name a server that comes from one of those files.
- **Progress updates and readable narration.** The model's prose between tool calls can stay readable between folded runs of work, and the model may add a short progress line every few rounds of a long task. Turn it on under Settings → Chat behaviour; the live phase and estimated `tk/s` status remains.
- **Context and generation statistics.** A context gauge in the composer opens a panel with used/free tokens, a breakdown of what fills the window, the last round's prompt-processing and generation token counts, time and speed, and averages across the chat. Timings are stored with the chat, so they survive reloads.
- **Target-based context compaction.** When free context falls below the summary size plus padding, old turns are summarised and removed until the prompt (summary included) is at or below a target percentage (33% by default) of the model's context window. The provider's reported prompt count calibrates the estimate to the real tokenizer. The summary size, padding and target are settings. A long tool-heavy turn also stubs older tool output between calls; the full results stay in the transcript and remain available through `expand_context`. A separate **Tool result compaction threshold** stubs an individual over-long result as soon as it arrives (0 leaves that to context pressure); the compacted form is a head/tail digest, not a model-written summary. If the provider *still* refuses a request as too large — the token estimate was too low — the turn compacts once more, to at most 20% of the window, and retries that request. The transcript keeps everything; when no context window is known, the refusal is still shown as an error because there is no budget to compact against.
- **Repeated tool-call guard.** Three consecutive failures, or three repeated successful results that add no new information, from the same tool end the tool phase and ask for a final answer with tools disabled, so a model cannot burn the round budget retrying URL-encoded variants of a broken call. Results are fingerprinted after stripping echoed arguments, so a YouTube URL and its bare video id returning the same transcript count as the same result; short status messages from action tools are not treated as loops. The successful results it already has stay in context for that answer.
- **Sandboxed HTML previews.** HTML files made with `create_file` open in the file viewer as a preview, with a source toggle and Download. Scripts and external resources are blocked by default; a per-file checkbox opts in while keeping the page in an opaque sandbox.
- **A visible Steer button.** While a turn runs, typing turns the send arrow into a labelled **Steer** button for interjecting at the next safe point. With nothing typed it remains **Stop**; Alt+Enter still holds a message for later.
- **Cache-friendly final passes.** A forced final answer or an assistant's reply keeps the local chat's tool block and prefix, using a no-tools instruction instead of `tool_choice:none`, so a local engine only prefills the new tail. Remote endpoints keep `tool_choice:none`.
- **Titles from the model.** Automatic chat titles are requested after the first answer from the whole conversation so far, so earlier turns and retrieved details can shape the name. An **After every answer** mode refreshes the title from the whole conversation on each answer; a manual rename is kept. Both cost one extra request. On a local engine the title request extends the chat's exact system prompt, tool block and history so the prompt cache stays warm; a remote engine gets the conversation shortened to fit.
- **Skip to answer on llama.cpp.** While a local llama.cpp model is thinking or running tool calls, a Skip to answer button beside Stop ends the thought, skips the remaining tool work, and forces a tools-disabled final answer. It appears only where that endpoint's control route was found.
- **A transcript that follows without hijacking.** While an answer streams, a reader at the bottom follows it until its first line reaches the top, then stays there so the message can be read from the start. Scrolling up leaves the view untouched, including when the turn ends. Opening an unread chat lands the same way: at the start of its first unread answer.
- **Type straight into the message box.** With focus on a chat row, the transcript background or another non-text control, the first letter, digit or punctuation key focuses the composer and types normally. Text fields, selects, open menus and dialogs keep their keys.

Everything else follows upstream. The upstream documentation below still applies unless noted.

TinyWebUI is the chat interface of [TinySuite](https://tinysuite.dev), a set of small, local-first tools for AI agents. Bring an endpoint (OpenRouter, OpenAI, Groq, Ollama, vLLM, LM Studio, or anything else that speaks the OpenAI API), pick a model and a system prompt, and start working. Chats, documents and tool output stay in one SQLite file on your machine. There is no hosted backend and no account to create, and `npx tinywebui` needs no build step: the page ships prebuilt.

It comes pre-loaded with two TinySuite MCP servers, so a new install can already search the web and remember things:

- **[TinySearch](https://github.com/TinySuiteHQ/TinySearch)** searches, reads and reranks the web locally. It doesn't need a search API key.
- **[TinyContext](https://github.com/TinySuiteHQ/TinyContext)** is a local long-term memory that recalls only what fits the token budget.

## Highlights

- **Durable conversations.** Edit, retry, rewind, fork, full-text search, and folders with instructions of their own (a chat in a folder also searches only that folder's chats). Each chat keeps its own model. A running turn belongs to the server, so you can reload and come back to it.
- **Assistants.** Personas you talk to in a messenger thread each, with their own prompt, tools, approval rule and memory. Tiny is built in, browses the web for you, and checks in once a day only when it has something worth saying. Make your own on the page, from a file, or by asking. The memories Tiny and your assistants share can be reviewed and edited under **Settings → Memories**.
- **Files and images from the model.** It writes reports, tables, pages and code as files you open and download, and generates images when an image model is configured. A reply that used web pages lists them with their sites' icons.
- **Steer a turn while it runs.** Press Enter or click the **Steer** button to reach the model at the next safe point, or Alt+Enter to hold a follow-up.
- **MCP over stdio, Streamable HTTP or SSE.** Calls that can change something wait for your approval.
- **Lookups run together.** Searches, page reads and memory lookups the model asks for at once run side by side instead of one after another, after any approval they need. Writes and browser tools stay one at a time.
- **Attachments.** Text and source files, PDFs, DOCX and images, phone photos included (HEIC too). An image goes to the model as the picture alone: turned the right way up, scaled to what a model reads, and stripped of its metadata (where it was taken, the camera, the times) before it leaves the browser, and again on the server. A file attached to a steering or follow-up message travels with that message.
- **Hybrid local search** (BM25 plus a small on-device embedding model) over documents and past chats.
- **Long chats that stay affordable.** Cache-friendly prefixes, summarising old turns when the model's window fills, and per-round token statistics.
- **Automations.** Cron-scheduled prompts that run in a chat of your choice.
- **Private by default.** The first account becomes the administrator; later local accounts come from a single-use invitation, or, with `access.allowRequests: true` (off by default), ask from the sign-in page and wait for an admin to approve them. Teams can alternatively sign in with an OpenID Connect provider (Keycloak, Authentik, Entra ID, Google, ...) or put an SSO gateway in front ([docs/deploy.md](docs/deploy.md#7-without-a-gateway-openid-connect)).
- **Display names.** Local accounts can set the name they are shown as under Settings → Account, and the config file can set anyone's by email: `"access": { "displayNames": { "anna@example.com": "Anna" } }`. It is cosmetic: sign-in and access never read it. The file wins; otherwise gateway and OIDC accounts keep the name their provider gives them.
- **Managed from files.** Version-controlled config that hot-reloads, refuses typos and has a fingerprint you can check against a running instance.
- **Themes.** Fall Fairy and Cyber Grid are included. See [theme authoring](web/public/themes/README.md) to write your own.

## Quick start

Requires **Node.js 22.13** or later. The bundled TinySearch and TinyContext servers also need **[uv](https://docs.astral.sh/uv/)**, which fetches them the first time they start. With sign-in on, each person gets their own memories and search history, and both keep their data in TinyWebUI's own folder ([docs/multi-user-mcp.md](docs/multi-user-mcp.md)).

```bash
npx tinywebui
```

Open <http://127.0.0.1:7777> and create the first account with a password of at least 10 characters. That account becomes the administrator and can invite others from Settings → People & roles, where requests for access from the sign-in page also wait for approval. Settings then opens on Models: add a connection (`connectors` in the config: any OpenAI-compatible URL, with an API key if it needs one), then the models people can pick from it. Every model, with its prompt, sampling and caching, belongs to a connection. The same in `tinywebui.config.json` (start from `example.tinywebui.config.json`):

```json
{
  "connectors": [
    {
      "id": "local",
      "baseUrl": "http://localhost:11434/v1",
      "maxConcurrentSessions": 2,
      "models": [{ "id": "llama", "label": "Llama 3.2", "model": "llama3.2" }]
    }
  ]
}
```

A connector that needs a key takes `"apiKey": "${NAME}"`, filled in from the environment, or the key typed into Settings. `maxConcurrentSessions` (on a connector, or at the top level for the default connection) caps how many chat turns may use that provider at once; the rest wait before their first model request.

**Discover models** on a connection reads that endpoint's model listing (`/v1/models` first for a bare connector URL, falling back to root `/models` for servers that only expose the older path, and llama.cpp's `/props` when needed) and adds every model it lists with its served context window. A suggested **Max output tokens** is filled from the endpoint's own output limit, or a quarter of the window, capped at 8,192. A later discovery removes entries it added earlier when the endpoint no longer lists them; hand-added models are kept. The server also checks configured endpoints in the background with the same free model-listing request and runs that discovery on startup and when an endpoint comes back online. The context window also drives compaction: when free context falls below the summary size plus padding, old turns are summarised and removed until the prompt is at or below the target percentage of that window. Summary size, padding and target are settings; a model with no known context window is not compacted.

Extra MCP files use the same server-map shape as `mcp.json`. List them under `mcpFiles` in `tinywebui.config.json` (the MCP page's Config file view also saves this list) and they are merged after `mcp.json`; on a duplicate server name, `mcp.json` wins.

With accounts, a role decides what its people may use (features, models, what they may personalise) and, under Settings → People & roles, what their chats run with: its own prompt (which replaces the system prompt), default model, temperature, token and tool-turn limits, question timeout and tool approval. A value left blank keeps the global one. The prompt, temperature, token and tool-turn limits and tool approval can also be set for one model at a time, over the role's own. In the file these are `access.roles.<name>.settings` and `access.roles.<name>.modelSettings.<model id>`:

```json
{ "access": { "roles": { "student": { "features": ["chat"], "models": ["fast", "smart"],
  "settings": { "systemPrompt": "Explain step by step.", "model": "fast", "toolApproval": "all" },
  "modelSettings": { "smart": { "temperature": 0.2, "maxTokens": 2000 } } } } } }
```

`tinywebui.config.json` describes the deployment (endpoints, connectors, models, policy) and holds no secrets. A key is either a `${NAME}` reference, filled in from the environment, or kept in `tinywebui.secrets.json` beside it: what the Settings panel saves, and the generated session-signing secret. A key written straight into the config file moves there the next time the server starts. Accounts, password hashes and conversations live in `tinywebui.db`. TinyWebUI keeps the secrets file and the database readable by their owner only; keep them private and backed up.

`npx tinywebui` keeps the config, keys, database and embedding models in one folder per user: `~/Library/Application Support/TinyWebUI` on macOS, `%LOCALAPPDATA%\TinyWebUI` on Windows and `~/.local/share/tinywebui` (or `$XDG_DATA_HOME/tinywebui`) on Linux. Run it in a folder that has its own `tinywebui.config.json`, or pass `--config`, to use that instead. It uses keyword search until you run `npx tinywebui models pull fast` (about 90 MB) to enable hybrid search.

From a clone, run `npm install && npm start`.

With Docker, run the image from [Docker Hub](https://hub.docker.com/r/marcellm01/tinywebui) (amd64 and arm64), then create the administrator with an email address and password in the browser. The email is checked for valid format; TinyWebUI does not send mail or require a mail server for local accounts:

```bash
docker run -d --name tinywebui -p 127.0.0.1:7777:7777 -v tinywebui-data:/data marcellm01/tinywebui
```

Get the first administrator’s setup code with `docker exec tinywebui node bin/tinywebui.ts users setup-code` and enter it on the setup screen.

This publishes port 7777 on the host's loopback interface only. Keep the data volume: it contains the accounts, conversations and local password hashes.

| Tag | Image |
| --- | --- |
| `latest` | Hybrid search, with the embedding model baked in. Includes uv, so the bundled TinySearch and TinyContext start as they do with `npx`. |
| `light` | Keyword search only, smaller. No uv: connect MCP servers over HTTP. |

Each image is signed with cosign and carries an SBOM and build provenance. To build it yourself from a clone, run `docker compose build && docker compose up -d`.

Since no mail is sent, there is no emailed reset. People change their own password under Settings → Account, and an admin can set a new one for anyone from Settings → People & roles. If the admin is the one locked out, run this on the server, where it prints a new password and signs that account out everywhere (`--stdin` reads the password instead):

```bash
node bin/tinywebui.ts users password owner@example.com                          # from a clone
docker exec tinywebui node bin/tinywebui.ts users password owner@example.com            # docker run
docker compose exec tinywebui node bin/tinywebui.ts users password owner@example.com
```

 `npm start` and `npx tinywebui` default to multiuser setup. To run a local workspace without login, explicitly set `"authMode": "local"` in `tinywebui.config.json`; this mode binds only to loopback and has full access to settings and data, without account management. The runtime images contain Node.js but no npm/npx (the default one has uv for the bundled servers); connect other MCP servers over HTTP or include their executables in a custom image.

The former password-only `single` mode now fails startup instead of opening without login. To move such an installation to local accounts, set `authMode` to `multiuser`, restart, and create the administrator in the browser. On that first setup, existing unowned chats, files, artifacts, folders and automations move to the new administrator. Remove any `TINYWEBUI_PASSWORD` environment variable; it no longer selects an auth mode.

## Documentation

The full reference lives at **[tinysuite.dev/docs/tinywebui](https://tinysuite.dev/docs/tinywebui/)**:

| Topic | Covers |
| --- | --- |
| [Quick start](https://tinysuite.dev/docs/tinywebui/#quick-start) | npx, clone, Docker |
| [Configuration](https://tinysuite.dev/docs/tinywebui/#configuration) | Environment variables, every setting, the model catalog |
| [MCP tools](https://tinysuite.dev/docs/tinywebui/#mcp-tools) | Adding servers, tool approval, built-in tools |
| [Chats and attachments](https://tinysuite.dev/docs/tinywebui/#chats-and-attachments) | Documents, images, steering a turn |
| [Search](https://tinysuite.dev/docs/tinywebui/#search) | Hybrid retrieval, embedding models, tuning |
| [Automations](https://tinysuite.dev/docs/tinywebui/#automations) | Scheduled prompts |
| [Long chats](https://tinysuite.dev/docs/tinywebui/#long-chats-caching-and-compaction) | Caching and compaction |
| [Usage statistics](https://tinysuite.dev/docs/tinywebui/#usage-statistics) | Token use and attribution |
| [Access](https://tinysuite.dev/docs/tinywebui/#access) | Local invited users, explicit local mode, or a team behind SSO |
| [Deployment as code](https://tinysuite.dev/docs/tinywebui/#deployment-as-code) | JavaScript config, locked settings, roles and features |
| [CLI](https://tinysuite.dev/docs/tinywebui/#cli) | Every command |
| [Security and limits](https://tinysuite.dev/docs/tinywebui/#security-and-limits) | Exposure, MCP trust, what isn't included |

In this repository: [docs/architecture.md](docs/architecture.md) is how the pieces fit, what the app survives and how its pages are laid out, [docs/deploy.md](docs/deploy.md) is a scripted container deployment, [docs/multi-user-mcp.md](docs/multi-user-mcp.md) covers sharing one TinySearch and TinyContext between many users, [docs/mcp-management.md](docs/mcp-management.md) is the contract any MCP server can implement to get a page on the MCP page, [docs/config.schema.json](docs/config.schema.json) is the config schema (also `tinywebui schema`), and [docs/performance.md](docs/performance.md) is what the page costs a browser, with the method to measure it again.

## Development

```bash
npm test        # type check (server and page), then the whole suite, about 15 seconds on a fast disk
npm run dev     # the API on :7777, restarting on changes in server/, bin/ and shared/
npm run dev:web # the page on :5173 with hot reload, proxying /api to :7777
```

The server is TypeScript that Node runs directly, with no build step, so working from a clone needs Node.js 22.18 or later. The page is Vue 3 and TypeScript in `web/`, built by Vite into `dist/`, which the server serves; `npm start` builds it first, and during development `npm run dev:web` serves it with hot reload instead. The npm package ships JavaScript compiled from the server and the built page (`npm run build`, which `npm pack` runs) and works from 22.13.

[AGENTS.md](AGENTS.md) maps the codebase and says where new code goes. `npm run eval` runs model-behaviour evals from `evals/tasks/` and makes real API calls, so it costs money.

## License

Copyright (C) 2026 MarcellM01

TinyWebUI is free software, released under the [GNU Affero General Public License v3.0 or later](LICENSE). It comes with no warranty. If you run a modified version for users over a network, you must offer them the corresponding source code for that version.
