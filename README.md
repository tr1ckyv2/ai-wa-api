**English** | [Türkçe](README.tr.md)

# ai-wa-api — Local WhatsApp AI Assistant

![ai-wa-api admin panel, Status tab](docs/admin-status.png)

A local-first bridge between WhatsApp and a local LLM.
It connects to your WhatsApp account with [Baileys](https://github.com/WhiskeySockets/Baileys) and sends messages to a local OpenAI-compatible server ([llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server`).
No cloud AI API is needed. Messages, memory files and models stay on your computer.

The bot reads every incoming WhatsApp message that starts with a dot (`.`), sends it to the local model, and replies by quoting the original message.
The default prompts and tools are in Turkish; you can change the prompts and persona in `config.json`.

## Features

- **Chats on your own computer**: replies to messages that start with `.` in allowed chats; images are downloaded and sent to the vision model.
- **Three modes**:
  - **Self chat** ("Message yourself"): the owner talks to the assistant with full access to PC tools (when `enablePcTools` is on).
  - **Two-person OP chat** (for example, your partner's chat): both the owner writing from their own phone and the OP contact can write. Each message is tagged `[Owner]` or `[Op]` so the model tells them apart. PC tools work only on the owner's own messages and need `enablePcTools: true`.
  - **Normal contacts**: the assistant answers as your assistant and does not act as you.
- **Tools**:
  - `web_search`: weather (Open-Meteo), news and web results (Bing RSS, Google News RSS, Wikipedia). No API keys.
    The bot keeps up to 128 successful lookups in memory. It reuses news for 30 seconds, general searches for 60 seconds, forecasts for 2 minutes and coordinates for 1 hour. Failed and empty lookups are retried on the next request.
  - `recall_memory`: searches the full chat archive for old details. Used in the OP chat.
  - `pc_run` and `pc_screenshot` (Windows only, owner only, **off by default**): run PowerShell commands and take screenshots, sent as WhatsApp photos. Turn them on with `enablePcTools: true` in `config.json`.
- **SQLite memory** stores recent messages, the archive and OP summaries. The FTS5 index supports Turkish text search.
- **Semantic memory** finds similar ideas expressed in different words. Complete the [one-time setup](#local-semantic-memory) to use it in the OP chat and admin panel.
- **Automatic backups** run every 24 hours by default. The panel lists the seven most recent SQLite snapshots.
- **KV cache reuse**: the bot saves and restores the llama.cpp slot state, so the system prompt and history are not re-processed on every message.
- **Anti-repeat**: the bot checks its own recent replies and asks the model to rewrite repeated answers.
- **Chat commands**: `.yardim`, `.durum` and `.hafiza sil` (owner only, asks for confirmation).
- **Local admin panel** with performance charts, archive search and model switching. Disabled by default, requires `adminToken`.
- **Per-chat queues and merging**: every chat has its own queue, so a slow reply or a message burst in one chat does not block commands or message handling in other chats. Consecutive text messages from the same sender in the same chat are merged into one reply after a short wait (`mergeDelayMs`, default 350 ms). With one llama-server slot (`-np 1`), model replies are still generated one at a time. Each LLM request has a timeout (`llmTimeoutMs`, default 240000 ms); on timeout the bot sends the fallback reply and the queue keeps going.

## Requirements

- **Node.js 20 or newer**. Use Node.js 24 LTS x64 on Windows. If no prebuilt `better-sqlite3` binary is available, installation requires Python and Visual Studio C++ build tools on Windows.
- **llama.cpp `llama-server`** with an OpenAI-compatible `/v1/chat/completions` endpoint.
  - Use a chat model that supports **tool calling** and, for images, a matching **mmproj** vision file.
  - The example config uses `gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf` with `mmproj-gemma-4-26B-A4B-it-Q8_0.gguf`, alias `gemma4-26b`.
  - Any model that supports tools works; update `model`, `serverUrl` and the start script.
- **Windows 10/11** for `pc_run` and `pc_screenshot`. Other features work on Linux and macOS too.
- A **WhatsApp account** for the bot. You can use your own number (then tests run in self chat), or a separate number.

## Installation

### 1. Get the code and install dependencies

For an existing bot, follow [SQLite upgrade and backups](#sqlite-upgrade-and-backups). For a new installation, clone the branch that includes SQLite and model profiles.

```bash
git clone --branch codex/semantic-memory https://github.com/tr1ckyv2/ai-wa-api.git
cd ai-wa-api
npm ci
```

### 2. Install and start llama-server

1. Download or build llama.cpp with `llama-server`.
2. Download a tool-capable GGUF model and its mmproj file (for vision) into a folder, for example `C:\LocalAI\models`. You can use `download-model.sh` to download a GGUF file in parallel parts:

   ```bash
   bash download-model.sh "<gguf-url>" "/c/LocalAI/models/model.gguf" 8
   ```

3. Start the server. Example command:

   ```bash
   llama-server -m C:\LocalAI\models\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf ^
     --mmproj C:\LocalAI\models\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf ^
     --alias gemma4-26b -t 6 -c 16384 -b 1024 -ub 512 -np 1 -fa on ^
     -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 ^
     --slot-save-path C:\LocalAI\llama.cpp\slot-cache
   ```

   - `-t` is the number of CPU threads. Set it to your CPU core count (for example `6` or `8`). With a GPU, add `-ngl 99` (or the layer count that fits your VRAM).
   - `--jinja` enables the chat template with tool calling. Keep it.
   - `--mmproj` is required for images. Remove it if your model has no vision support.
   - `--slot-save-path` must point to the same folder as `slotDir` in `config.json`.
   - `-np 1` means one parallel request slot. Keep it at 1.
   - Check the server: open `http://127.0.0.1:8080/health` in a browser or run `curl http://127.0.0.1:8080/health`. It should respond.
4. On Windows, you can edit the paths in `start-llama.cmd` and run it. `start-llama-hidden.vbs` starts it without a console window.

### 3. Create your config

Two example configs are included: `config.example.json` with Turkish prompts and `config.example.en.json` with English prompts plus a full English `texts` block. Pick one, copy it to `config.json`, and edit it:

```bash
copy config.example.json config.json
# or, for English prompts:
copy config.example.en.json config.json
```

| Field | Meaning |
| --- | --- |
| `model` | Model alias passed to llama-server (`--alias`). |
| `serverUrl` | Address of llama-server, default `http://127.0.0.1:8080`. |
| `slotDir` | Folder for saved llama.cpp slot files. Must match `--slot-save-path`. |
| `owner.name` | Your name. The first word is used as the message tag, for example `Alex` gives `[Alex]: ...`. |
| `owner.profileFile` | Text file with facts about you, read into the system prompt. Copy `owner-profile.example.txt` to `owner-profile.txt` and edit it. |
| `owner.about` | Extra info about you as text. Used if the profile file is empty or missing. |
| `opContactName` | Display name and message tag for the OP contact, for example `Jordan` gives `[Jordan]: ...`. |
| `contacts` | Phone IDs and relationship labels (for example `"905000000001": "partner"`). |
| `allowedIds` | Phone IDs the bot answers. Put the OP contact's phone number here. |
| `opIds` | Phone IDs that have OP (full) permissions. Put the OP contact's phone number here. |
| `opChatIds` | Chat IDs for the two-person OP chat. Use both the phone number (PN) and the LID of that contact, because WhatsApp can send messages from either one. The old key name `semaChatIds` is still accepted. |
| `systemPrompt` | System prompt for normal contacts. |
| `opSystemPrompt` | System prompt for the two-person OP chat. It explains who writes `[Owner]` and who writes `[Op]`. |
| `selfSystemPrompt` | System prompt for the self chat (you talking to your assistant). |
| `opTurnNote` | Optional note added to every OP contact message. Leave `""` to use the built-in default (or `texts.defaultOpTurnNote`). Use it to set a persona or style for that contact. |
| `texts` | Optional. Tool descriptions and tool result messages (`tools`), log lines (`logs`), fallback replies (`replies`, including `replies.pcNotAvailable`), extra system prompt lines (`system`), `recallBlock`, summary prompt (`summaryPrompt`, `summaryOldBlock`), `defaultOpTurnNote`, `repeatRetry` and `pcTagRetry`. Keys you leave out use the Turkish defaults. `config.example.en.json` contains a full English `texts` object. |
| `enablePcTools` | Set `true` to turn on `pc_run` and `pc_screenshot` (off by default). They still work only on the owner's own messages. |
| `replyInGroups` | Set `true` to answer in groups (off by default). |
| `replyToSelfChat` | Set `true` to answer your own `.` messages in the self chat. |
| `maxHistoryMessages` | Recent messages kept for normal chats (default 8). |
| `opMaxHistoryMessages` | Recent messages kept for the OP chat (default 20). |
| `opTrimBatch` / `opSummaryBatch` | OP history is trimmed in batches and summarized after this many removed messages. |
| `maxReplyTokens` | Maximum tokens for a normal reply (default 120). OP owner turns can use 400 tokens and up to 8 tool rounds. |
| `mergeDelayMs` | Wait for more texts from the same sender (default 350 ms). `0` disables merging. A burst can extend the wait to at most three times this interval from the first message. |
| `slotIdleMs` | Delay before idle KV maintenance after a model reply (default 2000 ms). `0` schedules maintenance immediately. |
| `llmTimeoutMs` | Timeout for one LLM request in ms (default 240000 = 4 minutes). On timeout the bot sends the fallback reply. |
| `semanticMemory` | Enables local search when the model is installed (default `true`). Set to `false` to stop indexing and semantic search. |
| `backupIntervalHours` | Hours between backups (1–168, default 24). Use `0` for manual backups only. |
| `backupKeep` | Number of automatic and manual snapshots to retain in total (1–90, default 7). |
| `streamMetrics` | Requests streamed replies to time the first token (default `true`). Set to `false` for incompatible servers. |
| `adminEnabled` | Set `true` to start the optional admin panel (off by default). It listens on `adminHost` (default `127.0.0.1`) and needs `adminToken`. |
| `adminHost` | IPv4 address for the admin panel to listen on (default `127.0.0.1`). Use a LAN address only if you really need remote access. |
| `adminPort` | Port for the admin panel on `adminHost` (default 8787). |
| `adminToken` | Token for the admin panel. Use a long random value and keep it private. The panel does not start when this is empty. |
| `ftpEnabled` | Set `false` to turn off the optional FTP server. It starts with the admin panel when `ftpPassword` is set (default `true`). |
| `ftpHost` | FTP listen address (default `0.0.0.0`). |
| `ftpPort` | FTP port (default 2121). |
| `ftpUser` | FTP user name (default `admin`). |
| `ftpPassword` | FTP password. Leave empty to keep FTP off. Use a value different from `adminToken`. |
| `ftpTls` | Set `true` to use a TLS certificate for FTP (default `true`). If no certificate can be prepared, FTP runs without TLS. |
| `ftpRequireTls` | Set `true` to require TLS for FTP connections when TLS is available (default `true`). |

When you change the owner name or `opContactName`, also update the tags in `opSystemPrompt` (`[OwnerName]` / `[OpName]`).
The example config uses `Alex` and `Jordan`.
Shortcut: `npm run setup` creates `config.json` with a question-and-answer wizard (see [Setup wizard and doctor](#setup-wizard-and-doctor)).

### 4. Find WhatsApp chat IDs

WhatsApp uses two IDs for a contact:

- **Phone number (PN)**: country code and number, digits only, no `+`. Example: `905551112233`.
- **LID**: a numeric ID that WhatsApp uses in newer chats. It is different from the phone number.

To find them:

1. Put the phone number in `allowedIds` and `contacts`.
2. Start the bot (next step) and send `.test` from the contact's phone.
3. Look at `bot.log`. You will see the message log line (`texts.logs.message`; the default Turkish text is shown):

   ```text
   Mesaj: Name (905551112233, 123456789012345) -> test
   ```

   The first value is the phone number, the second is the LID if present. With a custom or English `texts.logs.message`, the line uses that wording, but the ID values stay the same.
4. For the OP chat, add both IDs to `opChatIds`. Add the phone number to `opIds` and `allowedIds`.

Self chat needs no IDs. The bot detects it from your own account (`fromMe` messages in your own chat).

### 5. Start the bot

```bash
node index.js
```

or `npm start`, or `start-bot.cmd` on Windows. On Windows, `start-bot-hidden.vbs` runs it in the background.

On first start:

1. A QR code is printed in the terminal and saved as `qr.png`.
2. On your phone, open **WhatsApp → Linked devices → Link a device** and scan the QR code.
3. The log shows the connected line (`texts.logs.connected`; default `WhatsApp baglandi. Hesap: ...`) when connected.
4. The bot warms up the model at startup so the first reply is faster. This can take a while on CPU. Watch `bot.log` for the warm-up line (`texts.logs.warmupDone`; default `Model isindi`).

Log texts come from `texts.logs` in `config.json` and use Turkish defaults. With `config.example.en.json` (or your own `texts`), these lines are in English or your own wording.

### 6. Test

- Open WhatsApp, go to **Message yourself** (self chat) and send `.merhaba`. The bot should reply and quote your message.
- Send `.hava durumu` to test the web tool.
- Send a photo with a caption starting with `.` to test the vision model.
- From an allowed contact, send `.naber`.
- In the OP chat, both the OP contact and you (from your own phone) can write. The bot answers the last writer: `[Owner]:` gets owner mode (with PC tools); `[Op]:` gets the OP contact persona without PC tools. If the model writes an inline `<pc_screenshot />` tag on an OP contact message, the bot asks it to rewrite without the tag and uses `texts.replies.pcNotAvailable` if the tag comes back.

## Setup wizard and doctor

You can create `config.json` with a short question-and-answer wizard (`setup.js`):

```bash
npm run setup
```

The wizard asks for the prompt language, model alias, llama-server URL, slot folder, your name, the OP contact name, the OP phone number and LID, other allowed numbers, and whether to enable PC tools. It fills the example config with your answers, updates the owner and OP names in the prompts, and saves the old config as `config.json.bak` before it writes a new one. Review the prompts in `config.json` after the wizard.

To check your setup, run:

```bash
npm run doctor
```

The doctor prints `OK`, `WARN` and `FAIL` lines and exits with code 1 when a check fails. It checks:

- Node.js, dependencies, SQLite and FTS5 support. If the database exists, the doctor checks the active model profile and reads the search index.
- `config.json`: valid JSON, required fields, prompts, empty allow lists, `opIds` inside `allowedIds`, `opChatIds`, and PC tool state.
- Admin panel: when `adminEnabled` is `true`, checks that `adminToken` is not empty, that `adminPort` is valid (1-65535, default 8787), and that the panel answers on `http://127.0.0.1:<port>`. When off, it reports that the panel is off.
- llama-server: `/health`, the model alias in `/v1/models`, and the model file path from `/props` (or `--model <path>`).
- WhatsApp session: `auth/creds.json` exists, is valid JSON and is paired.

Use `node doctor.js --config <file>` to check another config file and `node doctor.js --model <path>` to check a model file directly.

## CPU performance and measurement

Existing `config.json` settings take precedence. To shorten the old wait, change `"mergeDelayMs": 1500` to `350` and restart the bot. When a normal chat exceeds the recent history limit, it drops two complete turns where possible. The full history remains in `memory.sqlite`.

Replies no longer wait for a slot save. When idle, the bot prepares the next prompt if needed and saves the latest slot. A new request interrupts background generation. Partial caches are discarded. Switching chats saves a dirty slot before restoring the next one. If you force a shutdown before a save, the server can recompute the missing prefix from chat history.

The bot remembers the last 2048 accepted message IDs in memory. A redelivered notification does not trigger a second reply. Identical texts with distinct IDs still work. The admin panel reads the log backwards to retrieve recent lines.

**Windows CPU only**. Stop the bot and llama-server. Run `npm run optimize` from the project folder. `scripts/optimize.mjs` defaults to `C:\LocalAI\llama.cpp\llama-bench.exe` and the example GGUF. Set the `LLAMA_BENCH` and `MODEL` environment variables for other paths. Use a recent llama.cpp build compatible with your CPU. The i7-4930K cannot run AVX2 builds.

The command tests 4, 5, 6, 8 and 12 threads up to the available CPU count, with three repetitions per test. Generation threads are limited to the CPUs in the `-C` mask (`0x555` by default: six physical cores); prompt threads are limited to the CPUs in the batch mask (`-Cb 0xFFF`: twelve). Set `CPU_MASK` and `BATCH_CPU_MASK` to match another CPU layout. It selects separate thread counts for prompt processing and generation, then compares `-b` and `-ub` combinations. The results, both masks included, go to a local `llama-cpu.json`. Both `start-llama.cmd` and `start-llama-hidden.vbs` use a matching profile on the next launch, or the same defaults when it is missing. The profile applies `-ngl 0`. Rename the file to return to GPU or default settings. The model, 16384 context and single slot are unchanged.

The admin Status tab and `[perf]` lines in `bot.log` show timings for the latest model reply. `totalMs` spans the first message through completion of the WhatsApp send attempt. `queueMs` covers the shared model queue and `slotMs` covers waiting for and switching slots. `promptMs`, `predictedMs`, `tokensPerSecond` and `cachedTokens` use server timings across all model calls in the turn. Missing values appear as a dash in the panel. Compare the same prompts in the same warm chat to evaluate real performance.

## Local semantic memory

After `npm ci` run `npm run setup:semantic` once in the project folder. The `scripts/setup-semantic.mjs` installer uses `curl` to download [multilingual MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2) and its tokenizer, then verifies file checksums. Windows 11 includes `curl.exe`. The download is about 130 MiB. Restart the bot. Semantic search runs offline from then on.

Try “Where did I park my car?” under **Memory → Semantic**. It can find “I left the vehicle outside the apartment.” Results are ranked by similarity, up to 40 per query. The score is not a probability. Choose **Keyword** for literal matches and pagination.

`semantic-worker.js` indexes recent messages first on a separate CPU thread. The panel shows how many messages remain. It uses the first 128 tokens of long messages. Large archives can take time to index. Indexing resumes after a restart. Vectors live in `memory.sqlite` and are removed when their chat is cleared.

`semantic.js` combines keyword and semantic results from the same chat during OP recall. Automatic recall skips the recent window and simple greetings. The bot falls back to keyword search when the model is missing or a semantic lookup takes more than 350 ms.

## SQLite upgrade and backups

Stop the bot. **Copy** any existing `config.json`, `memory.json`, `arsiv.json`, `hafiza-ozet-*.txt` and `hafiza-bekleyen-*.json` files to a secure folder. Leave the originals in place for the import. Run these commands in your existing project folder.

```powershell
git fetch origin
git switch codex/semantic-memory
git pull --ff-only origin codex/semantic-memory
npm ci
npm start
```

On first start, `memory-store.js` imports messages, summaries and pending messages into `memory.sqlite` in one transaction. Indexing a large archive can take time. Invalid data rolls back the import. Fix the file named in the error and start again.

**Verify the migration.** With the bot and llama-server running, open a second terminal in the project folder and run `npm run doctor`. Send `.durum` in WhatsApp to check the chat’s archive count. If the [admin panel](#admin-panel-optional) is enabled, look up an older message in **Memory**.

**Protect the old files.** After migration, the bot writes new messages only to SQLite. If you switch back to a previous release, those messages will be absent from the old JSON files. Clearing a chat with `.hafiza sil` or the panel leaves old files and logs intact. Once you verify the import, move the legacy memory files out of the project folder to a secure location. Deleting the database while those files are present will reimport old messages on the next start.

**To back up SQLite**, stop the bot and copy `memory.sqlite` together with any `memory.sqlite-wal` and `memory.sqlite-shm` files. They contain private messages in plain text.

**To measure search and write times**, run `npm run bench:memory`. The `scripts/bench-memory.mjs` script imports 100,000 synthetic messages in a temporary folder and leaves the real archive untouched. It reports the median and 95th percentile (`p95`) in milliseconds over 51 samples per operation. For model generation speed, see [CPU performance and measurement](#cpu-performance-and-measurement).

### Automatic backups and recovery

At startup `backups.js` creates a snapshot if none exists or one is due. Scheduling continues while the bot is running. Click **Backups → Back up now** for an extra snapshot. Every successful backup restarts the interval. Old copies beyond the retention limit are removed only after the new snapshot passes SQLite verification. Failed automatic backups retry in five minutes.

Unencrypted files in `backups/` include private messages, summaries, search indexes and model profiles. Keep `config.json`, the WhatsApp session, GGUF and KV files separately. Clearing a chat leaves older backups intact. Keep a secure copy on another drive for disk failure recovery.

1. Copy the command under the desired date in **Backups**. With the panel off, find the filename in `backups/`.
2. Stop the bot. Move `memory.sqlite` and any `-wal`, `-shm` and `-journal` sidecars together to a safe folder.
3. From the project folder run `npm run restore -- FILENAME.sqlite` using the filename alone. The `scripts/restore.mjs` command verifies the snapshot and refuses to overwrite an existing database.
4. Run `npm start` and verify the recent messages and active profile. Changes after the snapshot date remain in the files you moved aside.

## Admin panel (optional)

The admin panel is off by default. It is an optional local module (`admin.js`) that starts with the bot only when `adminEnabled` is `true` and `adminToken` is not empty. It listens only on `127.0.0.1`, and every API request needs the token.

1. Generate a token, for example:

   ```bash
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```

2. Add these fields to `config.json`:

   ```json
   "adminEnabled": true,
   "adminPort": 8787,
   "adminToken": "your-long-random-token"
   ```

3. Restart the bot. The log shows `texts.logs.adminReady` (default: `Yonetim arayuzu hazir: http://127.0.0.1:8787`).
4. Open `http://127.0.0.1:8787` on the same computer and enter the token.

Use the language selector at the top right to switch the panel and API errors between English and Turkish.

- **Status** shows the last 30 reply times, generation speed, queue, SQLite size and KV counters. A memory hit means the bot reused the same chat slot. The server reports actual token reuse in `cachedTokens`.
- **Chats** shows message counts and the latest message. Confirming **Clear memory** deletes the selected chat's recent messages, archive, summary, pending messages and slot files across all profiles.
- **Memory** searches one chat or the whole archive. **Keyword** matches the first 16 distinct terms of three or more characters together. Leave the query empty to browse the latest messages. Each page contains up to 40 results.
- **Backups** shows the schedule, next backup time and verified snapshots.
- **Models** lets you add a local profile, check connectivity, switch models and clear the active profile's KV files.
- **Logs** shows the latest lines from `bot.log`.
- **Terminal** runs PowerShell or CMD commands on the same Windows computer. It shows the current folder, the exit code and output, and cuts off a command after the timeout (120 seconds by default). Each command goes to `bot.log` through `texts.logs.terminalRun`. **Run as TrustedInstaller** asks for confirmation and runs the command with system file rights. A wrong command can damage Windows.
- **FTP** is a file explorer for all local drives with the bot account's read and write rights. You can move between folders, upload files by button or drag and drop, download, rename, delete and create folders. You can also run `.exe`, `.cmd`, `.bat`, `.ps1` and `.msi` files; **Auto-run uploaded executables** and **Run with TrustedInstaller** change how they start. The separate FTP server uses the `ftp*` settings above.
- **Settings** backs up the previous `config.json` to `config.json.bak` when saving. Click **Restart bot** and confirm to apply changes. Under systemd or launchd the service restarts the bot. When started manually, the bot launches a new process with the same command.

The API expects `Authorization: Bearer <token>`. To check status, run `curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8787/api/status`. Use an SSH tunnel for remote access. An empty token prevents startup of the panel and logs `texts.logs.adminNoToken`.

### Reading the performance dashboard

In **Status**, switch the chart between reply time, first token time and generation speed. The `performance.js` module reports the median (P50) and 95th percentile (P95) for up to 30 replies from the active model. Switching profiles resets the sample. CPU and RAM usage cover the entire machine. Bot memory shows the resident size of the Node.js process. The panel refreshes every four seconds.

`firstTokenMs` runs from the start of the final model request to the first text delta. Tool calls and previous rounds count toward total reply time. WhatsApp receives one completed reply. Missing stream or server metrics appear as dashes. The prompt reuse percentage requires both `cache_n` and `prompt_n`.

### Model profiles and KV cache

1. Start the target model with llama-server. The panel connects to a running server. llama-server handles GGUF loading and RAM usage. To run one large model at a time on 32 GB RAM, stop the previous server before starting the next one.
2. Under **Models → Add profile**, enter a name and a local server URL such as `http://127.0.0.1:8081`. Leave off the `/v1` path. Click **Find models** to list aliases from `/v1/models`.
3. Select an alias and click **Save profile**. On the saved profile, click **Check**, then **Activate**. Switching waits for the current reply to finish. The previous selection stays active if the endpoint is unreachable or the alias is missing.

![Status tab with reply time and KV cache counters](docs/models-1-liste.png)
![Models tab with the active config.json profile](docs/models-2-profil.png)
![Connection check result for the active profile](docs/models-3-baglanti-testi.png)
![Add profile form with aliases from Find models](docs/models-4-model-listesi.png)

One profile is active at a time. All profiles share chat history. The `models.js` module saves your selection in SQLite so it persists across restarts. To edit or remove a custom profile that is currently active, switch to another profile first. Edit the default profile in **Settings**. To return to the default model, start its server and activate the `config.json` profile under **Models**.

Enable slot files only for a single slot (`-np 1`) with the same `--slot-save-path` and `slotDir`. This option starts off for added profiles. Files are isolated by profile, server URL and alias. Unsupported slot APIs pause disk requests for 60 seconds. Clear the profile's KV files if you replace the GGUF behind an existing alias.

## Chat commands

The bot checks these commands before it calls the model. Commands are not added to the chat memory.

- `.yardim` — shows the command list and what the bot can do.
- `.durum` — shows the model, llama-server status, waiting message count, and memory/archive/summary counts for this chat. On the owner's own messages it also shows the PC tool state.
- `.hafiza sil` — works only on the owner's own messages (self chat, or your own messages in the OP chat). It asks for confirmation; send `.hafiza sil onayla` to delete this chat's recent memory, full archive, summary and cached llama.cpp slot state. Other contacts get a "not allowed" reply.

The command replies can be changed in `config.json` under `texts.commands` (and the command log line under `texts.logs.command`).

## Tests and CI

`test/features.test.mjs` covers backup, recovery, response streaming and timing calculations. If the model is installed, it also exercises Turkish semantic search with real inference.

The repository includes basic smoke tests (`test/smoke.test.mjs`) that use a fake local LLM server. Tests also cover cache maintenance and CPU profile selection with fixture results (`test/optimize.test.mjs`) and the web cache (`test/web.test.mjs`). They need no model, GPU or WhatsApp account. Documentation consistency checks live in `scripts/check-docs.mjs`. SQLite migration, search and model profiles are covered in `test/memory.test.mjs`.

```bash
npm install
npm test
npm run docs:check
```

The smoke tests work in a temporary folder and check config loading, tool lists, OP chat tags, chat commands, message merging, per-chat queues, the LLM timeout, the admin panel (language selector, localized API errors, token check, endpoints, chat memory clearing, restart endpoint and config saving) and the doctor admin panel checks (off, empty token, invalid port, not listening and listening). The documentation checks verify that `README.md` and `README.tr.md` have the same section and code block structure, that local links and anchors resolve, that every helper file is mentioned in both READMEs, that both example configs have the same top-level keys and all keys are documented, that the `texts` keys in `config.example.en.json` match the defaults in `index.js`, that the service and plist examples have their basic fields, and that the CI workflow runs both checks. GitHub Actions runs `npm ci`, `npm test` and `npm run docs:check` on every push and pull request (`.github/workflows/ci.yml`).

## GPU setup (CUDA)

The bot needs no change on the GPU side; only `llama-server` runs on the GPU.

1. Use a CUDA build of llama.cpp: download a prebuilt CUDA release (`llama-...-bin-win-cuda-x64.zip`) or build it with `-DGGML_CUDA=ON` (for example `cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=75` for RTX 2080 Ti). Check that `llama-server --list-devices` lists your NVIDIA GPU.
2. Set the GPU layers with `-ngl N`. The other layers stay on the CPU, so this is a hybrid setup. `-ngl 99` puts all layers on the GPU when they fit.
3. The 16.8 GB example model does not fit fully in 11 GB (for example RTX 2080 Ti). Start with `-ngl 20` and adjust:

   ```bash
   llama-server -m C:\LocalAI\models\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf ^
     --mmproj C:\LocalAI\models\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf ^
     --alias gemma4-26b -ngl 20 -t 6 -c 16384 -b 1024 -ub 512 -np 1 -fa on ^
     -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 ^
     --slot-save-path C:\LocalAI\llama.cpp\slot-cache
   ```

   - Raise `-ngl` while `nvidia-smi` shows free VRAM. On a CUDA out of memory error, lower it.
   - Smaller models (7B-14B Q4) fit fully in 11 GB; use `-ngl 99` for them.
   - For MoE models you can also keep expert layers on the CPU with `--n-cpu-moe N` to free VRAM.
   - Changing `-ngl` does not change `config.json`. If you change the model or prompts, clear the slot cache as described in Customization.

## How it works

```text
WhatsApp message (starts with ".")
        |
        v
index.js (Baileys) ── tag message ([Owner]/[Op] in OP chat)
        |
        v
llama-server /v1/chat/completions  <── memory.sqlite
        |
        v
reply quoted to the original message (text and optional screenshot)
```

- Each turn writes the new messages and recent chat window in one SQLite transaction. The archive stays on disk.
- The OP summary is included in the system prompt. Automatic recall searches only that chat and excludes its recent window.
- With slot saves enabled, the bot keeps per-contact, per-model KV files under `slotDir`.
- If a reply is too similar to a recent reply, the bot asks the model to rewrite it once.

## Files created at runtime

| File | Purpose |
| --- | --- |
| `auth/` | WhatsApp login session. Keep it private. |
| `config.json` | Your settings. Not in git. |
| `config.json.bak` | Backup of the previous config (setup wizard and admin panel save). |
| `semantic-model/` / `backups/` | Local MiniLM assets and private SQLite backups. |
| `memory.sqlite` | Messages, search index, summaries, pending messages, model profiles and selection. |
| `memory.sqlite-wal`, `memory.sqlite-shm` | SQLite write-ahead log and shared memory. |
| `bot.log` | Log file. |
| `qr.png` | Temporary QR code for linking. |
| `slot-cache` files (`slotDir`) | llama.cpp KV cache files. |

All of these are ignored by `.gitignore`. Never commit `config.json`, `auth/` or memory files.

## Windows helpers

- `start-llama.cmd` / `start-llama-hidden.vbs`: start llama-server. Edit the paths at the top first.
- `start-bot.cmd` / `start-bot-hidden.vbs`: start the bot.
- `install-autostart.ps1`: adds shortcuts to the Windows Startup folder for llama-server and the bot:

  ```powershell
  powershell -ExecutionPolicy Bypass -File install-autostart.ps1
  ```

- `download-model.sh`: downloads a GGUF file in parallel parts (works in Git Bash or any bash on Windows, Linux, macOS).

## Linux and macOS helpers

- `start-llama.sh`: starts llama-server with the same CPU flags as the Windows script. It uses `~/LocalAI/llama.cpp` and `~/LocalAI/models` by default; override `LLAMA_DIR`, `MODEL`, `MMPROJ`, `SLOT_DIR`, `THREADS`, `PORT` or `ALIAS` with environment variables. Set `slotDir` in `config.json` to the same `SLOT_DIR`.
- `start-bot.sh`: starts the bot (`./start-bot.sh`). Make both scripts executable once with `chmod +x start-bot.sh start-llama.sh`.
- `ai-wa-api.service`: example systemd unit for running the bot in the background. Edit `User`, `WorkingDirectory` and `ExecStart` first, then:

  ```bash
  sudo cp ai-wa-api.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now ai-wa-api
  journalctl -u ai-wa-api -f
  ```

  Start `llama-server` separately with `start-llama.sh` or `llama-server.service` below. The systemd units are Linux only; on macOS use `ai-wa-api.plist` and `llama-server.plist` below.
- `ai-wa-api.plist`: example launchd agent for macOS. It starts the bot at login and restarts it when it stops. Edit the Node.js path (`which node`) and `WorkingDirectory` first, then:

  ```bash
  mkdir -p ~/Library/LaunchAgents
  cp ai-wa-api.plist ~/Library/LaunchAgents/
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai-wa-api.plist
  ```

  Start `llama-server` separately (`start-llama.sh` or `llama-server.plist` below). To stop and remove the agent: `launchctl bootout gui/$(id -u)/ai-wa-api` and delete the plist from `~/Library/LaunchAgents/`. Output goes to `/tmp/ai-wa-api-launchd.out.log` and `/tmp/ai-wa-api-launchd.err.log`.
- `llama-server.service`: example systemd unit for llama-server. It is managed separately from the bot. Edit `User`, `WorkingDirectory` and `ExecStart` paths first, create the slot folder, then:

  ```bash
  sudo cp llama-server.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now llama-server
  journalctl -u llama-server -f
  ```

  Control the bot and the server separately: `sudo systemctl status llama-server ai-wa-api` or `sudo systemctl restart llama-server`.
- `llama-server.plist`: example launchd agent for llama-server on macOS, separate from the bot agent. Edit the paths first, create the slot folder, then:

  ```bash
  cp llama-server.plist ~/Library/LaunchAgents/
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/llama-server.plist
  ```

  Start and stop the two agents separately (`launchctl kickstart -k gui/$(id -u)/llama-server`, `launchctl bootout gui/$(id -u)/llama-server`). Output goes to `/tmp/llama-server-launchd.out.log` and `/tmp/llama-server-launchd.err.log`.

## Customization

- **Language**: all fixed texts of the bot can be changed from the `texts` object in `config.json`: tool descriptions and tool results (`tools`), log lines (`logs`), fallback replies (`replies`, including `replies.pcNotAvailable`), extra system prompt lines (`system`), `recallBlock`, the archive summary prompt (`summaryPrompt`, `summaryOldBlock`), `defaultOpTurnNote`, `repeatRetry` and `pcTagRetry`. Keys you leave out use the Turkish defaults. `config.example.en.json` includes a complete English `texts` object, so an English setup is in English everywhere; `config.example.json` uses the Turkish defaults. For other languages, edit the prompts and the `texts` object. The web search results and sources in `web.js` stay Turkish.
- **Persona**: edit `systemPrompt`, `opSystemPrompt`, `selfSystemPrompt` and `opTurnNote`.
- **Weather default location**: if a weather question has no city name, `web.js` uses Istanbul. Change `DEFAULT_PLACE` in `web.js`.
- **Reply length**: change `maxReplyTokens`. The prompts also ask for short replies.
- **To change the default model**, set `-m` in the start script to the GGUF file. Match `--alias` to `model` in `config.json`. If another profile is active, switch back to the default in [Models](#model-profiles-and-kv-cache).
- **KV cache** can be cleared for the active profile from Models. If the panel is unavailable, stop the bot, remove `slot-*.bin` and `warmup-*.bin` in `slotDir`, then restart. The legacy `warmup.bin` is unused.

## Troubleshooting

The log lines below are the default Turkish texts. If you changed `texts.logs` in `config.json` (for example with `config.example.en.json`), your log text is different; the key in parentheses shows which entry to look for.

- If the first reply is slow, check **model warm-up**. A change to the system prompt or chat history can increase the time to the first reply. Watch `bot.log` for the warm-up line (`texts.logs.warmupDone`, default `Model isindi`) and the loaded-memory line (`texts.logs.slotLoaded`, default `... hafizasi yuklendi ...`). On Windows, use the [CPU benchmark](#cpu-performance-and-measurement) to select thread counts.
- **LLM error in the log (`texts.logs.llmError`, default `LLM hatasi`)**: llama-server is not running, not ready, or `serverUrl`/`model` is wrong. Check `http://127.0.0.1:8080/health` and the llama-server console. On a timeout, look for the `texts.logs.llmTimeout` line; the bot sends `texts.replies.llmFailed` as the reply.
- **QR code does not appear**: delete the `auth/` folder and start the bot again. Scan the new `qr.png`.
- **Session logged out (`texts.logs.loggedOut`, default includes `loggedOut`)**: the WhatsApp session was removed from the phone. Delete `auth/`, restart, and link the device again.
- **PC tools say they only work on the owner's messages**: that is expected. `pc_run` and `pc_screenshot` work only in self chat or on the owner's own messages in the OP chat, and only on Windows.
- **PC tool commands cannot start programs**: the bot runs PowerShell from your user home folder. Keep commands non-interactive (no prompts that wait for input).

## Security notes

- `pc_run` and `pc_screenshot` are off by default. They work only after you set `enablePcTools: true` in `config.json`, and only on the owner's own messages (self chat, or your own messages in the OP chat). `pc_run` runs PowerShell commands with your Windows user rights. Treat the owner's WhatsApp account and the `opIds` / `opChatIds` lists as full access to your computer.
- Fill `allowedIds` with only people you trust. When `allowedIds` is empty, the bot answers `.` messages from everyone; the bot prints a warning at startup. It also warns at startup when `opIds` or `opChatIds` is empty.
- The admin panel is off by default, listens on `adminHost` (default `127.0.0.1`) and needs `adminToken`. Keep the token private and do not expose the port to the network; use an SSH tunnel for remote access.
- The `auth/` folder is a full WhatsApp login session. Do not share or commit it.
- This bridge talks to your local model server, but it also fetches web search results from public services (Open-Meteo, Bing, Google News, Wikipedia).
- WhatsApp automation with unofficial libraries can go against WhatsApp's terms. Use it responsibly and at your own risk.
- To report a security vulnerability, follow [SECURITY.md](SECURITY.md). Do not open a public issue with exploit details.

## License

This project is licensed under the [MIT License](LICENSE).

Copyright (c) 2026 tr1ckyv2
