/// <reference types="node" />
//
// claude-pty-wrapper.ts  v2.4.0
//
// TypeScript wrapper that drives Claude Code's TUI via the `ptyx` library.
// Designed to be called by AI agents or scripts.
//
// Changes from v2.3.0:
//   - --model / -m flag to select Opus, Sonnet, Haiku, or any pinned model ID.
//     Equivalent env var CLAUDE_MODEL (or use Claude Code's own ANTHROPIC_MODEL).
//   - Help text now lists the model aliases and pinned IDs.
//
// Changes from v2.2.1:
//   - Two-level logging: --verbose shows phase-by-phase progress with
//     timing; --debug adds per-tick polling state, byte counts, ptyx
//     event lifecycle, retry decisions, and extracted-answer previews.
//   - Both levels separate: verbose is high-level lifecycle, debug is
//     internal mechanics. Verbose is "what is the wrapper doing right
//     now", debug is "show me everything you know".
//
// Changes from v2.2.0:
//   - Logging refactored into silent / verbose / debug levels with
//     CLI flags (--verbose, --debug, --silent), env vars, and a
//     programmatic setLogLevel() export.
//
// Dependencies:
//   npm install ptyx @xterm/headless
//   npm install -D typescript tsx @types/node
//
// ===============================================
// USAGE
// ===============================================
//
//   bash:        npx tsx claude-pty-wrapper.ts "Hello"
//   PowerShell:  $env:CLAUDE_DEBUG="1"; npx tsx claude-pty-wrapper.ts --json "Hello"
//   CMD:         set CLAUDE_DEBUG=1 && npx tsx claude-pty-wrapper.ts --json "Hello"
// ===============================================

import { createWithAdapter, type Agent } from 'ptyx';
import { registerAiAdapters } from 'ptyx/adapters/ai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import xtermHeadless from '@xterm/headless';

const { Terminal } = xtermHeadless as { Terminal: new (opts: TerminalOpts) => HeadlessTerm };

// ---------- Local headless-terminal typings ----------
interface TerminalOpts {
  cols: number;
  rows: number;
  allowProposedApi?: boolean;
  scrollback?: number;
}
interface BufferLine {
  translateToString(trimRight?: boolean): string;
}
interface ActiveBuffer {
  length: number;
  getLine(y: number): BufferLine | undefined;
}
interface HeadlessTerm {
  buffer: { active: ActiveBuffer };
  write(data: string): void;
}

// ---------- Constants ----------
const WRAPPER_VERSION = '2.4.0';

// ---------- Logging levels ----------
// silent  : no stderr output, no debug file dumps  (default)
// verbose : print [wrapper] log lines to stderr
// debug   : verbose + dump raw buffer & final screen to disk
//
// Activated via CLI flags (--verbose / --debug) or env vars
// (CLAUDE_VERBOSE=1 / CLAUDE_DEBUG=1). CLI flags take precedence.
type LogLevel = 'silent' | 'verbose' | 'debug';

let LOG_LEVEL: LogLevel = (() => {
  if (process.env.CLAUDE_DEBUG === '1' || process.env.CLAUDE_DEBUG === 'true')
    return 'debug';
  if (
    process.env.CLAUDE_VERBOSE === '1' ||
    process.env.CLAUDE_VERBOSE === 'true'
  )
    return 'verbose';
  return 'silent';
})();

export function setLogLevel(level: LogLevel): void {
  LOG_LEVEL = level;
}
function isVerbose(): boolean {
  return LOG_LEVEL === 'verbose' || LOG_LEVEL === 'debug';
}
function isDebug(): boolean {
  return LOG_LEVEL === 'debug';
}
export type { LogLevel };

const PROMPT_GLYPH = '\u276F';      // ❯
const RESPONSE_BULLET = '\u25CF';   // ●

// ---------- Exit codes ----------
export const ExitCodes = {
  OK: 0,
  GENERIC_ERROR: 1,
  BAD_ARGS: 2,
  TIMEOUT: 3,
  TUI_NOT_READY: 4,
  PREMATURE_EXIT: 5,
  EMPTY_RESPONSE: 6,
  PROMPT_NOT_ACCEPTED: 7,
} as const;

export type ExitCode = (typeof ExitCodes)[keyof typeof ExitCodes];

// ---------- Public types ----------
export interface AskOptions {
  timeoutMs?: number;
  stabilityMs?: number;
  readyTimeoutMs?: number;
  submitDelayMs?: number;
  minResponseMs?: number;
  promptEchoTimeoutMs?: number;
  responseStartTimeoutMs?: number;
  charDelayMs?: number;
  cols?: number;
  rows?: number;
  debugFile?: string;
  claudeBin?: string;
  claudeArgs?: string[];
}

export interface ResponseMeta {
  durationMs: number;
  model: string | null;
  version: string | null;
  tokens: number | null;
  durationStatus: string | null;
  finishReason: string;
  wrapperVersion: string;
}

export interface OkResult {
  ok: true;
  answer: string;
  meta: ResponseMeta;
}

export interface ErrResult {
  ok: false;
  error: { code: string; message: string; exitCode: number };
  meta: { durationMs: number; wrapperVersion: string };
}

export type AskResult = OkResult | ErrResult;

interface RunResult {
  answer: string;
  finishReason: string;
  meta: {
    model: string | null;
    version: string | null;
    tokens: number | null;
    durationStatus: string | null;
  };
}

class WrapperError extends Error {
  code: string;
  exitCode: number;
  constructor(code: string, exitCode: number, message: string) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.name = 'WrapperError';
  }
}

// ---------- Helpers ----------
function dbg(...args: unknown[]): void {
  if (isVerbose()) console.error('[wrapper]', ...args);
}

/**
 * Verbose log: high-level lifecycle, phase boundaries, timing. Always
 * emitted in verbose AND debug modes. Designed for someone watching a
 * single run interactively.
 */
function vlog(...args: unknown[]): void {
  if (isVerbose()) console.error('[wrapper]', ...args);
}

/**
 * Debug log: low-level internals (buffer sizes, per-tick polling state,
 * extracted screen contents, raw I/O). Only emitted in debug mode.
 * Can be very chatty — use to investigate a broken run.
 */
function dlog(...args: unknown[]): void {
  if (isDebug()) console.error('[debug]', ...args);
}

/** Format milliseconds as a short human string */
function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>(r => setTimeout(r, ms));
}

/**
 * Type a string into the agent one character at a time, with a small delay
 * between each. This avoids node-pty's auto bracketed-paste wrapping
 * (\x1b[200~ ... \x1b[201~) on large writes, which Claude Code's TUI
 * interprets as a paste rather than as typed input. Real typing makes the
 * subsequent Enter (\r) reliably submit the prompt.
 */
async function typePrompt(
  agent: Agent,
  text: string,
  charDelayMs: number,
): Promise<void> {
  for (const ch of text) {
    agent.write(ch);
    if (charDelayMs > 0) await sleep(charDelayMs);
  }
}

function snapshotScreen(term: HeadlessTerm): string[] {
  const buf = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    lines.push(line ? line.translateToString(true) : '');
  }
  return lines;
}

// ---------- Chrome detection (extended for Claude Code 2.1+ welcome panel) ----------
const SPINNER_GLYPHS = '\\u2728\\u2733\\u2734\\u2736-\\u274B*\\u00b7\\u2219';
const SPINNER_LINE_RE = new RegExp(
  `^[${SPINNER_GLYPHS}]\\s+[A-Z][a-z]+(?:ed|ing|ied)?\\b.{0,60}$`,
);
const STATUS_NOGLYPH_RE = new RegExp(
  `^[A-Z][a-z]+(?:ed|ing|ied)\\s+(?:for\\s+\\d+s\\b|\\.{2,3}|\\u2026).{0,40}$`,
);
const STATS_LINE_RE =
  /^\(?\s*(?:\d+s\s*[\u00b7·]?\s*)?[\u2191\u2193]?\s*\d+\s+tokens?\s*\)?$/i;

const CHROME_PATTERNS: RegExp[] = [
  // Block / shade chars
  /[\u2580-\u259F]{2,}/,
  // Box-drawing borders: anything that looks like a TUI frame
  /[\u2500-\u257F]/,
  // Banner & branding
  /Claude Code\s+v?\d/i,
  /^(Opus|Sonnet|Haiku)\s+[\d.]+/i,
  /\bClaude Max\b/i,
  /\(\d+[KM]\s+context\)/i,
  // Welcome panel contents
  /^Welcome back\b/i,
  /Tips for getting started/i,
  /\/init to create a CLAUDE\.md/i,
  /\/release-notes\b/i,
  /'s Organization\s*$/i,
  /^[a-z]:[\\/]/i,                 // windows path lines
  /^\/[^\s]+$/,                    // unix path lines
  /\u25C9\s+\S+\s+\u00b7\s*\//,    // project header
  /^Try ["'].*["']\s*$/i,
  /^\?\s*for shortcuts/i,
  /\besc to interrupt\b/i,
  /\bshift\s*\+\s*tab\b/i,
  /^[\u2500-\u257F\u2580-\u259F]+$/,
  /IDE extension (install|connection) failed/i,
  /\/status for info/i,
  // Claude Code 2.1+ TUI hints and panels
  /\bctrl\+[a-z]\s+to\s+/i,
  /^What's new\s*$/i,
  /^Added\s+`/,
  /\bnpm i -g @anthropic-ai\/claude-code\b/i,
  // Generic horizontal separator lines (long runs of single chars)
  /^(.)\1{20,}$/,
];

function isChromeLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^\u276F\s*$/.test(t)) return true;
  if (SPINNER_LINE_RE.test(t)) return true;
  if (STATUS_NOGLYPH_RE.test(t)) return true;
  if (STATS_LINE_RE.test(t)) return true;
  return CHROME_PATTERNS.some(re => re.test(t));
}

// ---------- Metadata detection ----------
function detectMeta(screen: string[]): {
  model: string | null;
  version: string | null;
  tokens: number | null;
  durationStatus: string | null;
} {
  const text = screen.join('\n');
  return {
    version: text.match(/Claude Code\s+v?([\d.]+)/i)?.[1] ?? null,
    model: text.match(/((?:Opus|Sonnet|Haiku)\s+[\d.]+)/i)?.[1] ?? null,
    tokens: Number(text.match(/[\u2191\u2193]\s*(\d+)\s*tokens?/i)?.[1]) || null,
    durationStatus:
      text.match(/\b[A-Z][a-z]+(?:ed|ing|ied)\s+for\s+(\d+s)\b/)?.[1] ?? null,
  };
}

// ---------- Response detection ----------
function hasResponseStarted(screen: string[], promptText: string): boolean {
  const promptTrim = (promptText || '').trim();
  for (const raw of screen) {
    if (raw.trim().startsWith(RESPONSE_BULLET)) return true;
  }
  let realLines = 0;
  for (const raw of screen) {
    if (isChromeLine(raw)) continue;
    const t = raw.trim().replace(/^\u276F\s*/, '').trim();
    if (!t) continue;
    if (
      promptTrim &&
      (t === promptTrim ||
        (t.startsWith(promptTrim) && t.length - promptTrim.length < 5))
    ) {
      continue;
    }
    realLines++;
    if (realLines >= 1 && t.length > 5) return true;
  }
  return false;
}

function isPromptEchoed(screen: string[], promptText: string): boolean {
  const promptTrim = (promptText || '').trim();
  if (!promptTrim) return true;
  for (const raw of screen) {
    const t = raw.trim();
    const stripped = t.replace(/^\u276F\s*/, '').trim();
    if (
      stripped === promptTrim ||
      (stripped.startsWith(promptTrim) &&
        stripped.length - promptTrim.length < 5) ||
      (promptTrim.length > 20 && stripped.startsWith(promptTrim.slice(0, 20)))
    ) {
      return true;
    }
  }
  return false;
}

// ---------- Extraction ----------
function extractFromScreen(lines: string[], promptText: string): string {
  const promptTrim = (promptText || '').trim();
  const kept: string[] = [];

  for (const raw of lines) {
    if (isChromeLine(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed) {
      if (kept.length > 0) kept.push('');
      continue;
    }
    if (promptTrim) {
      const stripped = trimmed.replace(/^\u276F\s*/, '').trim();
      if (
        stripped === promptTrim ||
        (stripped.startsWith(promptTrim) &&
          stripped.length - promptTrim.length < 5)
      ) {
        continue;
      }
    }
    kept.push(raw);
  }

  while (kept.length && !kept[0].trim()) kept.shift();
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();

  if (kept.length > 0) {
    kept[0] = kept[0].replace(new RegExp(`^${RESPONSE_BULLET}\\s+`), '');
  }

  return kept.join('\n');
}

// ---------- Core run via ptyx ----------
async function _run(prompt: string, options: AskOptions = {}): Promise<RunResult> {
  const totalTimeoutMs = Number(
    options.timeoutMs ?? process.env.CLAUDE_TIMEOUT_MS ?? 180_000,
  );
  const stabilityMs = Number(
    options.stabilityMs ?? process.env.CLAUDE_STABILITY_MS ?? 2000,
  );
  const readyTimeoutMs = Number(
    options.readyTimeoutMs ?? process.env.CLAUDE_READY_TIMEOUT_MS ?? 30_000,
  );
  const submitDelayMs = Number(
    options.submitDelayMs ?? process.env.CLAUDE_SUBMIT_DELAY_MS ?? 500,
  );
  const minResponseMs = Number(
    options.minResponseMs ?? process.env.CLAUDE_MIN_RESPONSE_MS ?? 3000,
  );
  const promptEchoTimeoutMs = Number(
    options.promptEchoTimeoutMs ??
      process.env.CLAUDE_PROMPT_ECHO_TIMEOUT_MS ??
      5000,
  );
  const responseStartTimeoutMs = Number(
    options.responseStartTimeoutMs ??
      process.env.CLAUDE_RESPONSE_START_TIMEOUT_MS ??
      15_000,
  );
  const charDelayMs = Number(
    options.charDelayMs ?? process.env.CLAUDE_CHAR_DELAY_MS ?? 15,
  );

  const cols = Number(options.cols ?? 140);
  const rows = Number(options.rows ?? 40);
  const debugFile =
    options.debugFile ?? process.env.CLAUDE_DEBUG_FILE ?? 'claude-debug.txt';

  const claudeBin =
    options.claudeBin ??
    process.env.CLAUDE_BIN ??
    (process.platform === 'win32' ? 'claude.cmd' : 'claude');
  const claudeArgs = options.claudeArgs ?? [];

  vlog(`spawn: bin=${claudeBin} args=${JSON.stringify(claudeArgs)} cols=${cols} rows=${rows}`);
  vlog(
    `config: charDelay=${charDelayMs}ms submitDelay=${submitDelayMs}ms ` +
      `stability=${stabilityMs}ms minResp=${minResponseMs}ms ` +
      `timeout=${totalTimeoutMs}ms`,
  );
  dlog('env:', JSON.stringify({
    CLAUDE_BIN: process.env.CLAUDE_BIN,
    CLAUDE_TIMEOUT_MS: process.env.CLAUDE_TIMEOUT_MS,
    CLAUDE_CHAR_DELAY_MS: process.env.CLAUDE_CHAR_DELAY_MS,
    TERM: process.env.TERM,
    OS: process.platform,
    node: process.version,
  }));

  registerAiAdapters();
  dlog('AI adapters registered');

  const term: HeadlessTerm = new Terminal({
    cols,
    rows,
    allowProposedApi: true,
    scrollback: 5000,
  });

  const agent: Agent = await createWithAdapter({
    command: claudeBin,
    args: claudeArgs,
    cols,
    rows,
    env: { ...process.env, TERM: 'xterm-256color' },
    debug: isDebug(),
  });

  let rawBuffer = '';
  let lastDataAt = Date.now();
  let readyFired = false;
  let exited = false;
  let exitCode: number | null = null;
  let totalBytesIn = 0;
  let chunkCount = 0;
  const spawnedAt = Date.now();

  agent.on('data', (data: string, direction: 'in' | 'out') => {
    if (direction !== 'out') return;
    rawBuffer += data;
    lastDataAt = Date.now();
    term.write(data);
    totalBytesIn += data.length;
    chunkCount++;
    if (isDebug()) {
      // Sample logging: log every 10th chunk to avoid flooding stderr
      if (chunkCount <= 5 || chunkCount % 10 === 0) {
        dlog(
          `chunk #${chunkCount}: +${data.length} bytes ` +
            `(total ${totalBytesIn}B, ${fmtMs(Date.now() - spawnedAt)} elapsed)`,
        );
      }
    }
  });

  agent.on('ready', () => {
    readyFired = true;
    dlog(`ptyx 'ready' event fired (${fmtMs(Date.now() - spawnedAt)} after spawn)`);
  });

  agent.on('exit', (code: number | null) => {
    exited = true;
    exitCode = code;
    dlog(`ptyx 'exit' event: code=${code}`);
  });

  const dumpDebug = (): void => {
    if (!isDebug()) return;
    try {
      fs.writeFileSync(debugFile, rawBuffer);
      fs.writeFileSync(
        debugFile.replace(/\.txt$/, '.screen.txt'),
        snapshotScreen(term).join('\n'),
      );
    } catch {
      /* ignore */
    }
  };

  const cleanup = async (): Promise<void> => {
    try {
      await agent.dispose();
    } catch {
      /* ignore */
    }
  };

  // ---- Phase 1: Wait for TUI ready ----
  vlog('phase 1: waiting for TUI ready');
  const phase1Start = Date.now();
  const readyDeadline = phase1Start + readyTimeoutMs;
  let phase1Ticks = 0;
  while (Date.now() < readyDeadline) {
    phase1Ticks++;
    if (readyFired) break;
    const screen = snapshotScreen(term).join('\n');
    const hasGlyph = screen.includes(PROMPT_GLYPH);
    const idle = Date.now() - lastDataAt;
    if (isDebug() && phase1Ticks % 5 === 0) {
      dlog(
        `phase1 tick ${phase1Ticks}: ready=${readyFired} ` +
          `hasGlyph=${hasGlyph} idle=${idle}ms bytes=${totalBytesIn}`,
      );
    }
    if (hasGlyph && idle >= 500) {
      readyFired = true;
      break;
    }
    if (exited) break;
    await sleep(150);
  }

  if (!readyFired || exited) {
    vlog(`phase 1 FAILED after ${fmtMs(Date.now() - phase1Start)} (exited=${exited})`);
    dumpDebug();
    await cleanup();
    throw new WrapperError(
      'TUI_NOT_READY',
      ExitCodes.TUI_NOT_READY,
      `TUI never became ready in ${readyTimeoutMs}ms (binary: ${claudeBin}${
        exited ? `, exited code=${exitCode}` : ''
      })`,
    );
  }

  vlog(`phase 1 OK in ${fmtMs(Date.now() - phase1Start)} (${totalBytesIn} bytes buffered)`);

  // ---- Phase 2: Active settle ----
  vlog('phase 2: settling (waiting for stream to quiet down)');
  const phase2Start = Date.now();
  const settleStart = Date.now();
  while (Date.now() - settleStart < 5000) {
    if (Date.now() - lastDataAt >= 800) break;
    await sleep(100);
  }
  vlog(`phase 2 OK in ${fmtMs(Date.now() - phase2Start)}`);

  // ---- Phase 3: Send prompt with simulated typing (avoid bracketed paste) ----
  // node-pty on Windows wraps bulk writes in bracketed-paste markers
  // (\x1b[200~ ... \x1b[201~), which Claude Code's TUI treats as a paste
  // rather than typing. After a paste, Enter does not submit immediately.
  // To force "typed input" semantics, we write characters one at a time
  // with a small delay between each.
  vlog(
    `phase 3: typing ${prompt.length} chars at ${charDelayMs}ms/char ` +
      `(~${prompt.length * charDelayMs}ms total)`,
  );
  dlog(`prompt = ${JSON.stringify(prompt.slice(0, 200))}${prompt.length > 200 ? '…' : ''}`);
  const phase3Start = Date.now();
  await typePrompt(agent, prompt, charDelayMs);
  dlog(`typed in ${fmtMs(Date.now() - phase3Start)}, pausing ${submitDelayMs}ms before Enter`);
  await sleep(submitDelayMs);
  // CR is what Ink/Bubble Tea TUIs typically expect for Enter
  agent.write('\r');
  const promptSubmittedAt = Date.now();
  vlog(`phase 3 OK: prompt + CR sent in ${fmtMs(promptSubmittedAt - phase3Start)}`);

  // ---- Phase 4: Confirm the prompt was echoed ----
  vlog('phase 4: waiting for prompt to be echoed on screen');
  const phase4Start = Date.now();
  const echoDeadline = phase4Start + promptEchoTimeoutMs;
  let promptEchoed = false;
  let phase4Ticks = 0;
  while (Date.now() < echoDeadline) {
    phase4Ticks++;
    if (exited) break;
    if (isPromptEchoed(snapshotScreen(term), prompt)) {
      promptEchoed = true;
      break;
    }
    if (isDebug() && phase4Ticks % 5 === 0) {
      dlog(`phase4 tick ${phase4Ticks}: not echoed yet (${fmtMs(Date.now() - phase4Start)})`);
    }
    await sleep(150);
  }

  if (!promptEchoed) {
    vlog(`phase 4 first attempt failed after ${fmtMs(Date.now() - phase4Start)}, retrying`);
    dlog('clearing input with Ctrl-U and retyping at 2x delay');
    // Clear any partial state, then retype slowly
    agent.write('\x15');  // Ctrl-U: clear input line on most TUIs
    await sleep(300);
    await typePrompt(agent, prompt, charDelayMs * 2);
    await sleep(submitDelayMs);
    agent.write('\r');

    const retryDeadline = Date.now() + promptEchoTimeoutMs;
    while (Date.now() < retryDeadline) {
      if (exited) break;
      if (isPromptEchoed(snapshotScreen(term), prompt)) {
        promptEchoed = true;
        break;
      }
      await sleep(150);
    }
  }

  if (!promptEchoed) {
    vlog(`phase 4 FAILED after ${fmtMs(Date.now() - phase4Start)}`);
    dumpDebug();
    await cleanup();
    throw new WrapperError(
      'PROMPT_NOT_ACCEPTED',
      ExitCodes.PROMPT_NOT_ACCEPTED,
      `Prompt was not echoed by Claude within ${promptEchoTimeoutMs}ms; the TUI may not be accepting input.`,
    );
  }

  vlog(`phase 4 OK in ${fmtMs(Date.now() - phase4Start)}`);

  // ---- Phase 5: Wait for the response to actually start ----
  vlog('phase 5: waiting for response to start (looking for ● or non-chrome content)');
  const phase5Start = Date.now();
  const responseStartDeadline = phase5Start + responseStartTimeoutMs;
  let responseStarted = false;
  let phase5Ticks = 0;
  while (Date.now() < responseStartDeadline) {
    phase5Ticks++;
    if (exited) break;
    if (hasResponseStarted(snapshotScreen(term), prompt)) {
      responseStarted = true;
      break;
    }
    if (isDebug() && phase5Ticks % 5 === 0) {
      dlog(
        `phase5 tick ${phase5Ticks}: no response yet (${fmtMs(Date.now() - phase5Start)}, ` +
          `${totalBytesIn}B buffered, idle ${Date.now() - lastDataAt}ms)`,
      );
    }
    await sleep(200);
  }

  if (!responseStarted) {
    vlog(`phase 5 FAILED after ${fmtMs(Date.now() - phase5Start)}`);
    dumpDebug();
    await cleanup();
    throw new WrapperError(
      'EMPTY_RESPONSE',
      ExitCodes.EMPTY_RESPONSE,
      `Response never started within ${responseStartTimeoutMs}ms after submission.`,
    );
  }

  const responseStartedAt = Date.now();
  vlog(
    `phase 5 OK in ${fmtMs(responseStartedAt - phase5Start)} ` +
      `(response started, ${totalBytesIn}B buffered)`,
  );

  // ---- Phase 6: Poll for stable screen ----
  vlog(
    `phase 6: polling for stability ` +
      `(needs ${minResponseMs}ms response + ${stabilityMs}ms idle)`,
  );
  const phase6Start = Date.now();
  return new Promise<RunResult>((resolve, reject) => {
    let finished = false;
    let interval: NodeJS.Timeout;
    let pollTicks = 0;

    const finish = (
      ok: boolean,
      payload: RunResult | WrapperError,
      reason: string,
    ): void => {
      if (finished) return;
      finished = true;
      clearInterval(interval);
      dumpDebug();
      cleanup();
      const phase6Duration = Date.now() - phase6Start;
      const totalDuration = Date.now() - spawnedAt;
      vlog(
        `phase 6 ${ok ? 'OK' : 'FAILED'} in ${fmtMs(phase6Duration)} ` +
          `(reason=${reason}, total run=${fmtMs(totalDuration)}, ${totalBytesIn}B received)`,
      );
      if (isDebug() && ok) {
        const ans = (payload as RunResult).answer;
        dlog(`extracted answer: ${ans.length} chars`);
        dlog(`first 200 chars: ${JSON.stringify(ans.slice(0, 200))}`);
      }
      if (ok) resolve(payload as RunResult);
      else reject(payload as WrapperError);
    };

    agent.on('exit', (code: number | null) => {
      if (finished) return;
      finish(
        false,
        new WrapperError(
          'PREMATURE_EXIT',
          ExitCodes.PREMATURE_EXIT,
          `Process exited before response (code=${code})`,
        ),
        'premature-exit',
      );
    });

    interval = setInterval(() => {
      pollTicks++;
      const now = Date.now();
      const sinceSubmit = now - promptSubmittedAt;
      const sinceResponseStart = now - responseStartedAt;
      const idleFor = now - lastDataAt;

      if (isDebug() && pollTicks % 10 === 0) {
        dlog(
          `phase6 tick ${pollTicks}: sinceResp=${fmtMs(sinceResponseStart)} ` +
            `idle=${idleFor}ms bytes=${totalBytesIn} (need resp≥${minResponseMs} idle≥${stabilityMs})`,
        );
      }

      if (sinceResponseStart >= minResponseMs && idleFor >= stabilityMs) {
        const screen = snapshotScreen(term);
        const answer = extractFromScreen(screen, prompt);
        const meta = detectMeta(screen);

        if (answer && answer.length > 10) {
          finish(
            true,
            { answer, finishReason: 'stable-screen', meta },
            'stable-screen',
          );
        } else {
          finish(
            false,
            new WrapperError(
              'EMPTY_RESPONSE',
              ExitCodes.EMPTY_RESPONSE,
              'No content extracted from terminal screen.',
            ),
            'empty-screen',
          );
        }
        return;
      }

      if (sinceSubmit >= totalTimeoutMs) {
        finish(
          false,
          new WrapperError(
            'TIMEOUT',
            ExitCodes.TIMEOUT,
            `Timeout after ${totalTimeoutMs}ms.`,
          ),
          'global-timeout',
        );
      }
    }, 300);
  });
}

// ---------- Public API ----------
export async function ask(
  prompt: string,
  options: AskOptions = {},
): Promise<AskResult> {
  const startedAt = Date.now();
  try {
    const { answer, finishReason, meta } = await _run(prompt, options);
    return {
      ok: true,
      answer,
      meta: {
        durationMs: Date.now() - startedAt,
        ...meta,
        finishReason,
        wrapperVersion: WRAPPER_VERSION,
      },
    };
  } catch (err) {
    const e = err as WrapperError;
    return {
      ok: false,
      error: {
        code: e.code ?? 'GENERIC_ERROR',
        message: e.message,
        exitCode: e.exitCode ?? ExitCodes.GENERIC_ERROR,
      },
      meta: {
        durationMs: Date.now() - startedAt,
        wrapperVersion: WRAPPER_VERSION,
      },
    };
  }
}

// ===============================================
// CLI
// ===============================================
interface ParsedArgs {
  json: boolean;
  stdin: boolean;
  version: boolean;
  help: boolean;
  verbose: boolean;
  debug: boolean;
  silent: boolean;
  model: string | null;
  prompt: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    json: false,
    stdin: false,
    version: false,
    help: false,
    verbose: false,
    debug: false,
    silent: false,
    model: null,
    prompt: '',
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--stdin') out.stdin = true;
    else if (a === '--version' || a === '-V') out.version = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--debug') out.debug = true;
    else if (a === '--silent' || a === '--quiet' || a === '-q')
      out.silent = true;
    else if (a === '--model' || a === '-m') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        process.stderr.write(`Error: --model requires a value (e.g. --model sonnet)\n`);
        process.exit(ExitCodes.BAD_ARGS);
      }
      out.model = next;
      i++; // consume the value
    } else if (a.startsWith('--model=')) {
      out.model = a.slice('--model='.length);
    } else rest.push(a);
  }
  out.prompt = rest.join(' ').trim();
  return out;
}

function printHelp(): void {
  process.stdout.write(`claude-pty-wrapper v${WRAPPER_VERSION} (TS, ptyx-based)

Usage:
  npx tsx claude-pty-wrapper.ts [options] [prompt]

Output format (default: plain text, just the answer):
  --json              Structured JSON output (ok, answer, meta, errors)

Input:
  --stdin             Read prompt from stdin (instead of as an argument)

Model selection (default: account's configured default):
  -m, --model <name>  Pass through to claude --model <name>
                      Aliases: opus | sonnet | haiku | opusplan
                      Pinned IDs: claude-opus-4-7, claude-sonnet-4-6,
                                  claude-haiku-4-5-20251001, etc.

Info:
  --version, -V       Show version
  --help, -h          This help

Logging (mutually exclusive; default is silent):
  -v, --verbose       Print [wrapper] progress lines to stderr
      --debug         --verbose + dump raw buffer & final screen to disk
  -q, --silent        Force silent (override env vars)

Environment variables:
  CLAUDE_BIN                       Path to claude executable
  CLAUDE_MODEL                     Default model (same effect as --model)
  ANTHROPIC_MODEL                  Read directly by claude itself (alternative)
  CLAUDE_TIMEOUT_MS                Timeout in ms (default: 180000)
  CLAUDE_STABILITY_MS              Idle ms before considering screen stable (default: 2000)
  CLAUDE_READY_TIMEOUT_MS          Ready timeout in ms (default: 30000)
  CLAUDE_SUBMIT_DELAY_MS           Delay before pressing Enter (default: 500)
  CLAUDE_MIN_RESPONSE_MS           Min time after response starts (default: 3000)
  CLAUDE_PROMPT_ECHO_TIMEOUT_MS    Time to confirm prompt echo (default: 5000)
  CLAUDE_RESPONSE_START_TIMEOUT_MS Time to detect response start (default: 15000)
  CLAUDE_CHAR_DELAY_MS             Delay between typed chars in ms (default: 15)
  CLAUDE_VERBOSE=1                 Enable verbose logging (same as --verbose)
  CLAUDE_DEBUG=1                   Enable debug logging (same as --debug)
  CLAUDE_DEBUG_FILE                Path for raw debug dump (default: claude-debug.txt)

Exit codes:
  0=ok 1=error 2=bad-args 3=timeout 4=tui-not-ready
  5=premature-exit 6=empty-response 7=prompt-not-accepted
`);
}

async function readStdin(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const isDirectRun: boolean = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    process.exit(ExitCodes.OK);
  }
  if (args.version) {
    process.stdout.write(WRAPPER_VERSION + '\n');
    process.exit(ExitCodes.OK);
  }

  // CLI flags override env vars. Most specific wins:
  //   --silent < --verbose < --debug
  if (args.silent) setLogLevel('silent');
  else if (args.debug) setLogLevel('debug');
  else if (args.verbose) setLogLevel('verbose');

  let prompt = args.prompt;
  if (args.stdin) {
    const stdinData = (await readStdin()).trim();
    prompt = stdinData || prompt;
  }

  if (!prompt) {
    process.stderr.write('Error: no prompt provided (use argument or --stdin)\n');
    process.exit(ExitCodes.BAD_ARGS);
  }

  // Resolve model selection (CLI flag > env var > leave to Claude Code's default).
  // Env vars accepted: CLAUDE_MODEL (wrapper-specific) and ANTHROPIC_MODEL
  // (Claude Code's own env var; if set, Claude Code uses it on its own and
  // we don't need to pass --model).
  const modelFromEnv = process.env.CLAUDE_MODEL ?? null;
  const modelToUse = args.model ?? modelFromEnv;
  const claudeArgs: string[] = modelToUse ? ['--model', modelToUse] : [];

  const result = await ask(prompt, { claudeArgs });

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (result.ok) {
    process.stdout.write(result.answer + '\n');
  } else {
    process.stderr.write(`Error [${result.error.code}]: ${result.error.message}\n`);
  }

  process.exit(result.ok ? ExitCodes.OK : result.error.exitCode || 1);
}