# claude-pty-wrapper (TypeScript / ptyx)

A TypeScript wrapper that drives **Claude Code**'s TUI through a pseudo-terminal,
extracts the model's answer from the rendered screen, and returns it as either
plain text or structured JSON. Built on top of [`ptyx`](https://github.com/JacquesGariepy/ptyx),
which handles cross-platform PTY spawning and CLI-specific adapters.

> **Version 2.2.1.** Tested against Claude Code `v2.1.141` on Windows 11 +
> PowerShell + Node 22. Should also work on Linux/macOS but the heuristics
> are tuned against the Windows TUI rendering.

![alt text](image.png)

---

## ⚠️ Purpose & disclaimer — read this first

### What this project is
This is an **educational / research project** that demonstrates how to drive
an AI CLI's terminal UI programmatically when no first-class non-interactive
API is acceptable for your use case. It walks through the practical problems
you actually hit doing this:

- waiting for a TUI to be ready,
- distinguishing chrome (banners, borders, hints) from actual model output,
- the *bracketed-paste vs typed-input* trap that breaks Enter submission,
- detecting when a streaming response has actually started and finished,
- separating tool output (stdout) from operator diagnostics (stderr).

It's a useful reference if you're building agent infrastructure, CLI test
harnesses, or research tooling around AI assistants.

### What it is NOT
- **Not an official integration.** It is not endorsed, supported, or audited
  by the vendors of any AI CLI it drives (Anthropic, Google, OpenAI,
  GitHub, Mistral, etc.).
- **Not a stable contract.** The wrapper reads the *rendered terminal screen*
  and filters it with regex heuristics. Every minor release of the underlying
  CLI can break extraction (banners change, hints change, layouts change).
  This is screen-scraping, with all the fragility that implies.
- **Not a replacement for vendor-provided programmatic interfaces.** If the
  CLI you're wrapping offers a non-interactive mode, a JSON output mode,
  or an SDK — use those instead. They are designed for this and will be
  orders of magnitude more reliable.

### Risk acknowledgement
By running this wrapper you accept that:

1. **It interacts with paid services on your behalf.** Anything you submit
   to Claude Code (or any other CLI) is billed to your account, counts
   against your usage limits, and is subject to the vendor's terms of
   service. The wrapper does not enforce rate limits, budget caps, or
   approval gates.
2. **It may execute code the underlying CLI is allowed to execute.**
   Claude Code can run Bash, edit files, and call MCP servers when granted
   permission. The wrapper inherits whatever permissions exist in your
   project's `.claude/` config and `CLAUDE.md`. Running prompts through
   this wrapper without `--bare`-style isolation can trigger tool calls
   you did not explicitly authorize for that specific prompt.
3. **It may violate vendor terms of service.** Driving a TUI through a
   PTY to automate paid services may not be permitted by your provider's
   ToS. Check before you ship.
4. **Output may be inaccurate, truncated, or polluted.** The extractor
   does its best to strip chrome, but new CLI versions add new chrome
   patterns. You may get hints, banners, or partial answers mixed into
   `result.answer`. Always validate before downstream use.
5. **The wrapper is provided as-is.** No warranty, no liability. The same
   "use at your own risk" terms as the underlying [`ptyx` license](https://github.com/JacquesGariepy/ptyx/blob/main/LICENSE)
   apply here: you are solely responsible for performing any validation,
   testing, compliance, and security review for your environment, legal
   obligations, and operational requirements.

If any of the above is a deal-breaker for your situation, **stop here** and
use the vendor's official non-interactive interface.

---

## Why ptyx?

[`ptyx`](https://github.com/JacquesGariepy/ptyx) handles the parts of PTY work
that are tedious and error-prone:

- cross-platform spawn (Windows, macOS, Linux, WSL) via `node-pty`,
- adapter system with built-in detection for Claude, Copilot, Gemini, Ollama,
  Codex, Cursor, Aider, Mistral Vibe, LM Studio, OpenCode, VibeOS,
- normalized event API (`data`, `ready`, `exit`, `error`),
- automatic cleanup (`dispose()`),
- standardized I/O (`write`, `sendLine`, `sendKeys`, etc.).

This wrapper layers on top of ptyx the *Claude-Code-specific* parts:

- ANSI screen emulation via `@xterm/headless`,
- chrome-filtering heuristics tuned to Claude Code 2.1's TUI,
- a 6-phase state machine (ready → settle → type → echo → response-start → stable),
- a typed `ask(prompt, options)` API and a CLI compatible with shell pipelines.

---

## Installation

```bash
npm install
```

This pulls in `ptyx`, `@xterm/headless`, TypeScript, and `tsx`.

> ⚠️ The `claude` binary must be installed separately and available on `PATH`
> (or pointed to via `CLAUDE_BIN`). Install it with:
> ```bash
> npm install -g @anthropic-ai/claude-code
> ```

> 💡 **About the `ptyx` version pin.** Only `1.0.0` is published on npm
> (the `v1.0.1` git tag on GitHub was never published). `package.json`
> uses `"ptyx": "^1.0.0"`.

---

## Usage

### Development (no build)

#### Linux / macOS / WSL (bash)

```bash
# Plain text answer
npx tsx claude-pty-wrapper.ts "Explain how transformers work"

# JSON output (recommended for scripts and agents)
npx tsx claude-pty-wrapper.ts --json "Write a Python function to reverse a string"

# Prompt from stdin
echo "Long prompt..." | npx tsx claude-pty-wrapper.ts --stdin --json

# Verbose: see progress on stderr
npx tsx claude-pty-wrapper.ts --json --verbose "Hello"
```

#### Windows PowerShell

PowerShell does NOT accept the `VAR=value command` bash prefix syntax. Set
env vars separately with `$env:`:

```powershell
# Plain text
npx tsx claude-pty-wrapper.ts "Hello"

# JSON output
npx tsx claude-pty-wrapper.ts --json "Hello"

# Verbose, one-liner
$env:CLAUDE_VERBOSE="1"; npx tsx claude-pty-wrapper.ts --json "Hello"

# Reset env vars
Remove-Item Env:CLAUDE_VERBOSE -ErrorAction SilentlyContinue
```

#### Windows CMD

```cmd
REM Plain text
npx tsx claude-pty-wrapper.ts "Hello"

REM Verbose
set CLAUDE_VERBOSE=1 && npx tsx claude-pty-wrapper.ts --json "Hello"

REM Reset
set CLAUDE_VERBOSE=
```

#### Cross-platform alternative

```bash
npm install -D cross-env
npx cross-env CLAUDE_VERBOSE=1 npx tsx claude-pty-wrapper.ts --json "Hello"
```

### Production build

```bash
npm run build
node dist/claude-pty-wrapper.js --json "Hello"
```

### Programmatic usage

```ts
import { ask, setLogLevel } from './claude-pty-wrapper.js';

setLogLevel('verbose');  // 'silent' | 'verbose' | 'debug'

const result = await ask('Explain quantum computing in 2 sentences', {
  timeoutMs: 60_000,
  cols: 140,
  rows: 40,
});

if (result.ok) {
  console.log(result.answer);
  console.log('Model:', result.meta.model);
  console.log('Tokens:', result.meta.tokens);
} else {
  console.error(result.error.code, result.error.message);
}
```

---

## Output formats

The wrapper supports two output formats: **plain text** (default) and **JSON**
(opt-in with `--json`). Pick based on whether a human or a script is reading.

### Plain text (default)

```bash
npx tsx claude-pty-wrapper.ts "Hello"
# stdout: Bonjour Jacques! Prêt à travailler. Que puis-je faire pour toi?
```

Just the model's answer, nothing else. Follows the Unix convention: a CLI
prints its result and stays out of the way. Good for:

- Human reading (copy-paste into a chat, redirect to a file)
- Pipelines: `npx tsx claude-pty-wrapper.ts "..." | grep "..." | head -10`
- Redirection: `npx tsx claude-pty-wrapper.ts "..." > answer.md`

On error, **nothing is written to stdout**; the error goes to stderr and
the exit code signals failure:

```bash
$ npx tsx claude-pty-wrapper.ts "Hello"
$ echo "exit code: $?"
exit code: 4
# stderr: Error [TUI_NOT_READY]: TUI never became ready in 30000ms
```

### JSON (`--json`)

```bash
npx tsx claude-pty-wrapper.ts --json "Hello"
```

```json
{
  "ok": true,
  "answer": "Bonjour Jacques! Prêt à travailler. Que puis-je faire pour toi?",
  "meta": {
    "durationMs": 8425,
    "version": "2.1.141",
    "model": "Opus 4.7",
    "tokens": null,
    "durationStatus": "3s",
    "finishReason": "stable-screen",
    "wrapperVersion": "2.3.0"
  }
}
```

Use JSON when you need:

- The model name, version, token count, or duration alongside the answer
- A consistent shape for both success and failure (errors come back as
  JSON too, see below)
- Programmatic parsing in a script or agent

On error, JSON output **still goes to stdout** with `ok: false`, so your
parser sees the same envelope no matter what happened:

```json
{
  "ok": false,
  "error": {
    "code": "TUI_NOT_READY",
    "message": "TUI never became ready in 30000ms (binary: claude.cmd)",
    "exitCode": 4
  },
  "meta": {
    "durationMs": 30214,
    "wrapperVersion": "2.3.0"
  }
}
```

The exit code is still set, so both `if ($result.ok)` after parsing AND
`if ($LASTEXITCODE -eq 0)` work in scripts.

### Choosing between them

| Scenario | Format |
|---|---|
| Reading the answer yourself | default |
| Piping into `grep`/`awk`/`jq -R`/etc. | default |
| Redirecting to a `.txt` / `.md` file | default |
| Script that parses the answer | `--json` |
| Agent that uses `model`, `tokens`, `durationMs` | `--json` |
| Need uniform error handling | `--json` |
| Logging / monitoring / metrics | `--json` |

> **No other formats are supported.** No `--yaml`, no `--xml`, no streaming
> JSONL. The wrapper extracts the response after the screen stabilizes, so
> there's nothing useful to stream out incrementally. If you need
> token-by-token streaming, use the vendor's official SDK.

### Example: PowerShell pipeline

```powershell
# Plain text → string
$answer = npx tsx claude-pty-wrapper.ts "What's 2+2?" 2>$null
Write-Host "Answer: $answer"

# JSON → object
$result = npx tsx claude-pty-wrapper.ts --json "What's 2+2?" 2>$null | ConvertFrom-Json
if ($result.ok) {
  Write-Host "Answer: $($result.answer)"
  Write-Host "Took: $($result.meta.durationMs) ms"
} else {
  Write-Error "Failed: $($result.error.code) - $($result.error.message)"
}
```

### Example: bash pipeline

```bash
# Plain text
answer=$(npx tsx claude-pty-wrapper.ts "What's 2+2?" 2>/dev/null)
echo "Answer: $answer"

# JSON via jq
result=$(npx tsx claude-pty-wrapper.ts --json "What's 2+2?" 2>/dev/null)
if [ "$(echo "$result" | jq -r .ok)" = "true" ]; then
  echo "Answer: $(echo "$result" | jq -r .answer)"
  echo "Tokens: $(echo "$result" | jq -r .meta.tokens)"
else
  echo "Failed: $(echo "$result" | jq -r .error.code)" >&2
  exit 1
fi
```

---

## Model selection

By default, the wrapper does not specify a model, so Claude Code uses whatever
your account is configured for (typically Opus 4.7 on Max/Team Premium,
Sonnet 4.6 on Pro/Team Standard/Enterprise/API).

To override, use `--model <name>` (or the short form `-m`):

```bash
# Aliases (always resolve to the latest version of that tier)
npx tsx claude-pty-wrapper.ts --model sonnet  --json "Hello"
npx tsx claude-pty-wrapper.ts --model opus    --json "Architect this..."
npx tsx claude-pty-wrapper.ts --model haiku   --json "Rename foo to bar"

# Pinned model IDs (specific snapshots)
npx tsx claude-pty-wrapper.ts --model claude-opus-4-7 "Hello"
npx tsx claude-pty-wrapper.ts --model claude-sonnet-4-6 "Hello"
npx tsx claude-pty-wrapper.ts --model claude-haiku-4-5-20251001 "Hello"

# Hybrid alias: Opus for planning, Sonnet for execution
npx tsx claude-pty-wrapper.ts --model opusplan "Refactor the auth module"

# Both forms work
npx tsx claude-pty-wrapper.ts -m sonnet "Quick task"
npx tsx claude-pty-wrapper.ts --model=sonnet "Quick task"
```

### Available models (as of 2026-05)

| Alias | Resolves to | Best for |
|---|---|---|
| `opus` | Opus 4.7 | Complex reasoning, architecture, hard debugging |
| `sonnet` | Sonnet 4.6 | Default; 80-90% of coding tasks at lower cost |
| `haiku` | Haiku 4.5 | Fast/cheap: renames, formatting, simple Q&A, subagents |
| `opusplan` | Opus → Sonnet | Planning in Opus, execution in Sonnet |

**Pinned IDs** (use these for reproducibility — aliases drift as new versions ship):
`claude-opus-4-7`, `claude-opus-4-6`, `claude-opus-4-5-20251101`,
`claude-sonnet-4-6`, `claude-sonnet-4-5-20250929`,
`claude-haiku-4-5-20251001`.

> ⚠️ **Plan-tier limitations.** Opus requires Max ($100/mo), Team Premium, or
> API direct billing. Pro ($20/mo) gives you Sonnet and Haiku but **not Opus**.
> Asking for `--model opus` on a Pro account will fail at the Claude Code
> level, not at the wrapper level — you'll see the error in the answer field
> or as a premature exit. Check your plan with `/status` in interactive Claude.

### Via environment variable

If you always want the same model, set it once in your shell profile:

```powershell
# PowerShell: persistent for the session
$env:CLAUDE_MODEL = "sonnet"
npx tsx claude-pty-wrapper.ts --json "Hello"

# Or use Claude Code's own env var (it reads this directly, the wrapper
# doesn't need to do anything special)
$env:ANTHROPIC_MODEL = "claude-sonnet-4-6"
npx tsx claude-pty-wrapper.ts --json "Hello"
```

```bash
# bash: in ~/.bashrc or ~/.zshrc
export CLAUDE_MODEL=sonnet
```

### Precedence

`--model` CLI flag **>** `CLAUDE_MODEL` env **>** `ANTHROPIC_MODEL` env (read by
claude itself) **>** Claude Code's own configured default (`~/.claude/settings.json`,
project's `.claude/settings.json`, account default).

### Programmatic usage

```ts
import { ask } from './claude-pty-wrapper.js';

// Just pass --model through claudeArgs
const result = await ask('Hello', {
  claudeArgs: ['--model', 'sonnet'],
});
```

### Cost & latency trade-offs

Rough rule of thumb for a typical wrapper call (~5k tokens):

| Model | Speed | Relative cost | When to pick |
|---|---|---|---|
| Haiku | Fastest (~2× Sonnet) | ~⅕ of Opus | Mechanical work, subagents, high-volume batches |
| Sonnet | Fast | Baseline | Default for almost everything |
| Opus | Slower (~½ Sonnet) | ~1.67× Sonnet | Architecture, multi-file refactors, subtle bugs |
| opusplan | Mixed | Between Sonnet and Opus | Tasks with a clear "plan then implement" shape |

---

## Logging levels

Three levels, mutually exclusive. The most specific signal wins:
**CLI flag > env var > default (silent)**. Within CLI flags:
`--silent < --verbose < --debug`.

| Level | stdout | stderr | Side effects |
|---|---|---|---|
| `silent` *(default)* | JSON / answer | nothing | none |
| `verbose` | JSON / answer | phase-by-phase progress with timing | none |
| `debug` | JSON / answer | verbose lines + per-tick polling state, byte counts, retry decisions, extracted-answer previews, ptyx event lifecycle | dumps `claude-debug.txt` (raw bytes with ANSI) and `claude-debug.screen.txt` (final rendered screen) to disk |

### What verbose actually shows

```text
[wrapper] spawn: bin=claude.cmd args=[] cols=140 rows=40
[wrapper] config: charDelay=15ms submitDelay=500ms stability=2000ms minResp=3000ms timeout=180000ms
[wrapper] phase 1: waiting for TUI ready
[wrapper] phase 1 OK in 1.20s (4823 bytes buffered)
[wrapper] phase 2: settling (waiting for stream to quiet down)
[wrapper] phase 2 OK in 820ms
[wrapper] phase 3: typing 5 chars at 15ms/char (~75ms total)
[wrapper] phase 3 OK: prompt + CR sent in 590ms
[wrapper] phase 4: waiting for prompt to be echoed on screen
[wrapper] phase 4 OK in 310ms
[wrapper] phase 5: waiting for response to start (looking for ● or non-chrome content)
[wrapper] phase 5 OK in 1.45s (response started, 6204 bytes buffered)
[wrapper] phase 6: polling for stability (needs 3000ms response + 2000ms idle)
[wrapper] phase 6 OK in 4.20s (reason=stable-screen, total run=8.58s, 8912B received)
```

Each phase reports its duration. If something hangs you immediately see which
phase is stuck and for how long.

### What debug adds on top

```text
[wrapper] spawn: bin=claude.cmd args=[] cols=140 rows=40
[debug] env: {"CLAUDE_BIN":null,"CLAUDE_TIMEOUT_MS":null,"OS":"win32","node":"v22.10.0"}
[debug] AI adapters registered
[debug] chunk #1: +127 bytes (total 127B, 45ms elapsed)
[debug] chunk #2: +2048 bytes (total 2175B, 89ms elapsed)
[debug] chunk #3: +1832 bytes (total 4007B, 145ms elapsed)
[debug] chunk #4: +816 bytes (total 4823B, 198ms elapsed)
[debug] ptyx 'ready' event fired (1.05s after spawn)
[wrapper] phase 1 OK in 1.20s (4823 bytes buffered)
[wrapper] phase 3: typing 5 chars at 15ms/char (~75ms total)
[debug] prompt = "Hello"
[debug] typed in 75ms, pausing 500ms before Enter
[debug] phase5 tick 5: no response yet (1.00s, 5612B buffered, idle 150ms)
[debug] phase6 tick 10: sinceResp=3.00s idle=120ms bytes=8804 (need resp≥3000 idle≥2000)
[debug] phase6 tick 20: sinceResp=6.00s idle=2150ms bytes=8912 (need resp≥3000 idle≥2000)
[debug] extracted answer: 64 chars
[debug] first 200 chars: "Bonjour Jacques! Prêt à travailler. Que puis-je faire pour toi?"
[wrapper] phase 6 OK in 4.20s (reason=stable-screen, total run=8.58s, 8912B received)
```

Debug tells you:
- exactly how much data the PTY is receiving and when,
- whether ptyx fired its `ready` / `exit` events,
- whether each polling tick saw what it expected,
- what was actually extracted from the screen,
- environment context (Node version, platform, env-var overrides).

### Activation

```powershell
# CLI flags (preferred)
npx tsx claude-pty-wrapper.ts --json --verbose "Hello"
npx tsx claude-pty-wrapper.ts --json --debug   "Hello"
npx tsx claude-pty-wrapper.ts --json --silent  "Hello"

# Env vars
$env:CLAUDE_VERBOSE="1"
$env:CLAUDE_DEBUG="1"

# Programmatic
import { setLogLevel } from './claude-pty-wrapper.js';
setLogLevel('debug');
```

### Stream separation

Logs go to **stderr**; results go to **stdout**. You can always parse JSON
even when verbose/debug logs are on:

```powershell
# Capture JSON, discard logs
$result = npx tsx claude-pty-wrapper.ts --json --verbose "Hello" 2>$null
$obj = $result | ConvertFrom-Json

# Capture JSON AND save logs to a file (useful for postmortems)
$result = npx tsx claude-pty-wrapper.ts --json --debug "Hello" 2>session.log
```

```bash
# bash equivalents
result=$(npx tsx claude-pty-wrapper.ts --json --verbose "Hello" 2>/dev/null)
result=$(npx tsx claude-pty-wrapper.ts --json --debug "Hello" 2>session.log)
```

### When to use which level

- **silent**: production use, agent loops, anything in a pipeline.
- **verbose**: interactive debugging — you want to see progress and timing.
  Lightweight, ~10 lines per run.
- **debug**: investigating a specific failure. Heavy output (~50+ lines per
  run) plus disk dumps. Combine with `2>session.log` and inspect afterwards.

---

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `CLAUDE_BIN` | `claude` (or `claude.cmd` on Windows) | Path to the Claude Code executable |
| `CLAUDE_MODEL` | — | Default model (same effect as `--model`; see [Model selection](#model-selection)) |
| `ANTHROPIC_MODEL` | — | Read directly by `claude` itself; alternative to `CLAUDE_MODEL` |
| `CLAUDE_TIMEOUT_MS` | `180000` | Global timeout after prompt submission |
| `CLAUDE_STABILITY_MS` | `2000` | Idle time required for the screen to be considered stable |
| `CLAUDE_READY_TIMEOUT_MS` | `30000` | Max time for the TUI to become ready |
| `CLAUDE_SUBMIT_DELAY_MS` | `500` | Pause between typed prompt and Enter |
| `CLAUDE_MIN_RESPONSE_MS` | `3000` | Min time after response start before extracting |
| `CLAUDE_PROMPT_ECHO_TIMEOUT_MS` | `5000` | Max time to confirm the prompt was echoed |
| `CLAUDE_RESPONSE_START_TIMEOUT_MS` | `15000` | Max time to detect the start of a response |
| `CLAUDE_CHAR_DELAY_MS` | `15` | Delay between typed characters (avoids bracketed-paste mode) |
| `CLAUDE_VERBOSE` | — | `1` enables verbose logging |
| `CLAUDE_DEBUG` | — | `1` enables debug logging + disk dumps |
| `CLAUDE_DEBUG_FILE` | `claude-debug.txt` | Path for the raw byte dump in debug mode |

`ptyx` also reads its own env vars: `PTYX_DEBUG`, `PTYX_LOG_LEVEL`, `PTYX_LOG`,
`PTYX_SIMULATE`. See the [ptyx README](https://github.com/JacquesGariepy/ptyx#environment-variables).

---

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Generic error |
| 2 | Bad CLI arguments |
| 3 | Global timeout |
| 4 | TUI never became ready |
| 5 | Process exited before a response |
| 6 | Empty response (nothing extractable) |
| 7 | Prompt was typed but never accepted by the TUI |

---

## Using with other AI CLIs

`ptyx` ships adapters for many AI CLIs out of the box:

| CLI | ptyx adapter | Likely binary |
|---|---|---|
| Claude Code | `claudeAdapter` | `claude` |
| GitHub Copilot CLI | `copilotAdapter` | `gh copilot` |
| Google Gemini CLI | `geminiAdapter` | `gemini` |
| OpenAI Codex CLI | `codexAdapter` | `codex` |
| Cursor CLI | `cursorAdapter` | `cursor` |
| Aider | `aiderAdapter` | `aider` |
| Mistral Vibe | `mistralAdapter` | `mistral-vibe` |
| Ollama | `ollamaAdapter` | `ollama` |
| LM Studio | `lmstudioAdapter` | `lms` |
| OpenCode | `opencodeAdapter` | `opencode` |
| VibeOS | `vibeosAdapter` | `vibeos` |

### ⚠️ Important caveat

**This wrapper is Claude-Code-specific.** The 6-phase state machine,
the chrome-filtering regex, the prompt glyph (`❯`), the response bullet
(`●`), and the metadata extraction (model, version, token count) are
all tuned to Claude Code's TUI rendering.

If you point it at another CLI without modification, you will most likely
hit one of these failure modes:

- `TUI_NOT_READY` because the ready-glyph differs (Gemini uses `>`, Aider uses `>`),
- `PROMPT_NOT_ACCEPTED` because Enter semantics differ,
- `EMPTY_RESPONSE` because the chrome filter strips the actual answer
  (e.g. Ollama doesn't use `●`),
- garbled `answer` because banner lines aren't filtered.

What you get *for free* from this wrapper when targeting other CLIs:

- ✅ PTY spawn, cross-platform, with ptyx adapter auto-detection,
- ✅ `@xterm/headless` ANSI emulation,
- ✅ Per-char typing to avoid bracketed-paste issues,
- ✅ The stable-screen / response-start polling architecture,
- ✅ The structured `AskResult` / exit-code interface.

What you'll need to adapt:

- ❌ `PROMPT_GLYPH` constant,
- ❌ `RESPONSE_BULLET` constant (some CLIs use no bullet at all),
- ❌ `CHROME_PATTERNS` array,
- ❌ `detectMeta()` regex set.

### Example: adapt for Gemini CLI

```ts
// In claude-pty-wrapper.ts, override the constants and binary:
import { ask } from './claude-pty-wrapper.js';

const result = await ask('Write a haiku about TypeScript', {
  claudeBin: 'gemini',
  claudeArgs: [],
  // You'll likely also need to fork the file and adjust:
  //   - PROMPT_GLYPH (Gemini uses '>')
  //   - CHROME_PATTERNS (different banner, different hints)
  //   - hasResponseStarted (no '●' bullet in Gemini's output)
});
```

### Example: ptyx directly, no Claude-Code-specific layer

If your target CLI is well-behaved (clean output, clear prompt boundaries),
you can often skip this wrapper entirely and use ptyx alone:

```ts
import { createWithAdapter } from 'ptyx';
import { registerAiAdapters } from 'ptyx/adapters/ai';

registerAiAdapters();

// Ollama with a local model
const agent = await createWithAdapter({
  command: 'ollama',
  args: ['run', 'llama3'],
});

agent.sendLine('Explain entropy in 50 words.');
const msg = await agent.waitFor(/^>>>\s*$/m, 60_000);
console.log(msg.text);
await agent.dispose();
```

### Example: build a sibling wrapper

The honest recommendation if you want robust support for multiple CLIs is
to fork this file once per provider and rename:

- `claude-pty-wrapper.ts` (this file, Claude Code 2.1+)
- `gemini-pty-wrapper.ts` (Gemini CLI)
- `aider-pty-wrapper.ts` (Aider)
- etc.

Each one re-tunes the chrome filter and detection constants for its target.
The 6-phase state machine and most helpers carry over unchanged.

---

## Architecture: the 6-phase state machine

This is the diagnostic value of the project. Each phase has a clear pass/fail
criterion and a dedicated exit code.

| # | Phase | Pass criterion | Failure exit code |
|---|---|---|---|
| 1 | **Ready** | Screen shows `❯` AND ≥500 ms of silence | `4 TUI_NOT_READY` |
| 2 | **Settle** | ≥800 ms with no incoming data | (continues regardless) |
| 3 | **Send** | Type prompt char-by-char (with `charDelayMs` between each), then `\r` | — |
| 4 | **Echo** | Prompt text visible on screen within `promptEchoTimeoutMs`. Retry with `Ctrl-U` + slow retype if it isn't | `7 PROMPT_NOT_ACCEPTED` |
| 5 | **Response start** | `●` bullet OR non-chrome content >5 chars beyond the echo | `6 EMPTY_RESPONSE` |
| 6 | **Stable** | Idle ≥`stabilityMs` AND ≥`minResponseMs` since response started | `3 TIMEOUT` |

### Why per-character typing?

`node-pty` on Windows auto-wraps bulk `write()` calls in *bracketed paste*
markers (`\x1b[200~...\x1b[201~`). Claude Code 2.1's TUI treats those as a
paste, so the `\r` you send right after lands inside the paste buffer
instead of submitting the prompt.

Typing one character at a time, with even a tiny delay (15 ms default), bypasses
this auto-wrapping. The subsequent `\r` is then interpreted as a real Enter
keypress and the prompt is submitted normally.

This is the single most important fix in the wrapper. Without it, prompts
sit in the input box forever and the wrapper times out reading the welcome
screen.

---

## Troubleshooting

### `Error [PROMPT_NOT_ACCEPTED]: Prompt was not echoed by Claude within 5000ms`

The TUI received your keystrokes but didn't echo them. Most common cause:
`charDelayMs` is too low for your terminal. Try:

```powershell
$env:CLAUDE_CHAR_DELAY_MS="40"
npx tsx claude-pty-wrapper.ts --json --debug "Hello"
```

Inspect `claude-debug.screen.txt` afterwards. If the prompt is visible but
no `●` appeared, the prompt was accepted but the response hasn't started
yet — increase `CLAUDE_RESPONSE_START_TIMEOUT_MS`.

### `answer` contains banner / chrome text

A new release of Claude Code added a new hint or panel that isn't in
`CHROME_PATTERNS`. Run with `--debug` to dump the screen, look at
`claude-debug.screen.txt`, and add a regex for the new line to
`CHROME_PATTERNS` in the source.

### Process hangs on Windows after the first run

Sometimes the previous `claude.cmd` process isn't cleaned up. Run:

```powershell
Get-Process node | Where-Object { $_.MainWindowTitle -eq '' } | Stop-Process
```

### Bracketed-paste issues persist

Set `CLAUDE_CHAR_DELAY_MS` to 50+ ms. If still broken, the TUI may have
changed its input handling — open a debug session and inspect the raw
buffer in `claude-debug.txt` to see what escape sequences are actually
being exchanged.

---

## License

MIT. Inherits the same liability disclaimer as `ptyx`:

> The user acknowledges that any use of this source code, including examples,
> derivatives, adaptations, compilations, execution, or any other form of
> use, is undertaken solely at the user's own risk and responsibility.
> The author, contributors, and any associated parties shall not be held
> liable, directly or indirectly, for any damages, losses, claims, service
> interruptions, security incidents, data compromise, or other consequences
> arising from the use, misuse, interpretation, distribution, or inability
> to use this code, including in contexts not originally intended.
>
> This code is provided "as is," without warranty of any kind, express or
> implied, including but not limited to warranties of merchantability,
> fitness for a particular purpose, non-infringement, security, or
> error-free operation. The user is solely responsible for performing any
> validations, testing, compliance checks, and security measures required
> for their specific environment, legal obligations, and operational
> requirements.

---

## Acknowledgements

- [`ptyx`](https://github.com/JacquesGariepy/ptyx) by Jacques Gariépy — the
  universal PTY wrapper this project is built on.
- [`@xterm/headless`](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-headless)
  for headless ANSI terminal emulation.
- [`node-pty`](https://github.com/microsoft/node-pty) (transitively, via ptyx)
  for cross-platform PTY spawning.