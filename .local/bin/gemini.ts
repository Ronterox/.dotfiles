#!/usr/bin/env bun
/**
 * gemini.ts — ask Gemini from the terminal using your Firefox Google session.
 *
 * Questions, chat lists and transcripts go straight to Gemini's web
 * endpoints with the cookies of a Chromium profile (~25 MB, no browser).
 * Whatever the web API fails on runs in Playwright's headless Chromium, whose
 * Google cookies are imported from your Firefox.
 *
 *   gemini.ts "Explain quicksort in two sentences"
 *   echo "summarize: ..." | gemini.ts -
 *   gemini.ts --list                     # recent chats: id + title
 *   gemini.ts --search rust              # filter chats by title
 *   gemini.ts --session c119b56d "and why?"   # ask inside an existing chat
 *   gemini.ts --last "continue that"     # most recent chat
 *   gemini.ts --new "fresh question"     # force a clean chat (default)
 *   gemini.ts --json "What is 2+2?"
 *   gemini.ts --login / --reseed         # session maintenance
 *
 * Dependencies come from Bun's package cache (same as bunx); nothing is
 * installed globally and nothing is written next to this script. If Bun's
 * auto-install is disabled, run once as:
 *
 *   bunx --package playwright -- bun gemini.ts "question"
 *
 * Fresh answers stream to stdout as they arrive. Completion is detected from
 * Gemini's own "Stop response" button (rAF-driven), so the only delay is the
 * model's.
 *
 * Add --server-timeout SEC to keep one headless browser alive between calls
 * (this is on by default, 300s). The first call starts it, later calls reuse
 * it, and it exits after SEC seconds with no request or streamed output.
 * Use --no-server to always start a fresh browser.
 */

import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, chmodSync, rmSync, openSync, writeSync, closeSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from "node:crypto";
import { join } from "node:path";

const HOME = homedir();
const CACHE_DIR = join(process.env.XDG_CACHE_HOME || join(HOME, ".cache"), "gemini-cli");
const DEFAULT_PROFILE = join(CACHE_DIR, "chromium");
/** Firefox profile used only by --login: you sign in there, then its cookies
 *  are imported into the Chromium profile. */
const LOGIN_PROFILE = join(CACHE_DIR, "firefox");
/** Present once Google cookies have been imported into a Chromium profile. */
const SEED_MARKER = ".gemini-seeded";
const MCP_PROFILE = join(HOME, ".cache", "playwright-mcp-firefox-gemini");
const BROWSER_CACHE = join(HOME, ".cache", "ms-playwright");
const ORIGIN = "https://gemini.google.com";
const NEW_CHAT_URL = `${ORIGIN}/app`;

const STABLE_MS = 300; // fallback only: used when Gemini never showed a Stop button
const ANSWER_TIMEOUT_MS = 180_000;
const DEFAULT_SERVER_TIMEOUT_MS = 300_000;

type Session = { id: string; title: string; url: string };
type ColorMode = "auto" | "always" | "never";

type Options = {
  question: string;
  json: boolean;
  headed: boolean;
  verbose: boolean;
  login: boolean;
  reseed: boolean;
  profile: string;
  executable?: string;
  timeoutMs: number;
  list: boolean;
  search?: string;
  session?: string;
  /** Chats to delete (id, URL, or title substring). */
  delete: string[];
  last: boolean;
  fresh: boolean;
  transcript: boolean;
  stream: boolean;
  color: ColorMode;
  serverTimeoutMs: number;
  serverTimeoutExplicit: boolean;
  serve: boolean;
  noServer: boolean;
  stopServer: boolean;
  clearCache: boolean;
  status: boolean;
  short: boolean;
  markdown: boolean;
  pretty: boolean;
  chatFile?: string;
  browser: boolean;
  /** Internal (API recovery): print only the answer to this question. */
  answerTo?: string;
  /** "rid,rcid" of the answer to continue from (skips one lookup per follow-up). */
  parent?: string;
  /** Internal: wait for this chat's title, then update the caches and exit. */
  titleFor?: string;
  cookieSource?: string;
  logSink?: (msg: string) => void;
};

/* ------------------------------------------------------------------ *
 * Colour, in the spirit of rustc: bold red errors, bold yellow
 * warnings, cyan notes, dimmed progress.  Enabled on a TTY (or with
 * --color always) unless NO_COLOR is set, and never when piping.
 * ------------------------------------------------------------------ */

let COLOR_OUT = false;
let COLOR_ERR = false;

function initColor(mode: ColorMode): void {
  if (process.env.NO_COLOR) {
    COLOR_OUT = COLOR_ERR = false;
    return;
  }
  if (mode === "never") {
    COLOR_OUT = COLOR_ERR = false;
    return;
  }
  if (mode === "always") {
    COLOR_OUT = COLOR_ERR = true;
    return;
  }
  COLOR_OUT = !!process.stdout.isTTY;
  COLOR_ERR = !!process.stderr.isTTY;
}

const paint = (on: boolean, code: string, s: string) => (on ? `\u001b[${code}m${s}\u001b[0m` : s);
const dim = (s: string) => paint(COLOR_ERR, "2", s);
const errLabel = (s: string) => paint(COLOR_ERR, "1;31", s);
const warnLabel = (s: string) => paint(COLOR_ERR, "1;33", s);
const noteLabel = (s: string) => paint(COLOR_ERR, "1;36", s);
const outDim = (s: string) => paint(COLOR_OUT, "2", s);
const outBold = (s: string) => paint(COLOR_OUT, "1", s);

function errorMessage(msg: string): string {
  return `${errLabel("error")}: ${msg}`;
}
function warnMessage(msg: string): string {
  return `${warnLabel("warning")}: ${msg}`;
}
function noteMessage(msg: string): string {
  return `${noteLabel("note")}: ${msg}`;
}

function usage(code = 0): never {
  console.log(`gemini.ts — ask Gemini from the terminal

Usage:
  gemini.ts [options] "your question"
  echo "your question" | gemini.ts [options] -

Conversations:
  -l, --list          List recent chats (id<TAB>title) and exit
  -s, --search TEXT   List recent chats whose title matches TEXT and exit
      --session REF   Ask inside an existing chat (id, URL, or title substring)
      --last          Ask inside the most recent chat
      --new           Start a clean chat (default when no --session/--last)
      --transcript    Print the whole conversation so far (with --session/--last,
                      defaults to the most recent chat) and exit
      --delete REF    Delete a chat (id, URL, or title substring) and exit;
                      repeat for several (web API only)

Output:
  -j, --json          Print one JSON object (answer, url, timings...)
      --no-stream     Do not print words while they arrive
      --stream        With --json, stream words to stderr
      --color WHEN    Colour diagnostics: auto (default), always, never
  -m, --markdown      Answers as markdown source instead of plain text
  -P, --pretty        Render markdown in the terminal (glow, else mq-view;
                      override with GEMINI_RENDERER="cmd args")
      --chat-file F   After the call, write "id<TAB>title" of the chat to F (web
                      API: then "<TAB>rid<TAB>rcid", for --parent; a new chat's
                      title is the question until a background helper fills it in)
      --parent R,C    Continue from answer rid R / rcid C (from --chat-file)
                      instead of looking the chat's latest turn up

Web API (everything goes straight to Gemini's web endpoints, no browser; if
that fails, the browser takes over, with a warning when Google changed the format):
      --browser       Skip the web API for this call and use the browser

Background browser:
      --server-timeout SEC
                      Keep one headless browser alive; exit after SEC idle
                      seconds (default ${DEFAULT_SERVER_TIMEOUT_MS / 1000})
      --no-server     Ignore any background browser and start a fresh one
      --stop-server   Stop the background browser for this profile and exit
      --clear-cache   Delete the cached chat list used for title lookups
      --status        Show background-browser and cache status, then exit
      --short         With --status: one line, "<idle left> · <memory>"

Other:
      --headed        Show the browser window
      --login         Sign in to Google in a Firefox window, then import that
                      session into Chromium, exit
      --reseed        Re-import Google cookies from Firefox (your Firefox profiles,
                      the MCP profile, or the --login profile), exit
  -p, --profile DIR   Chromium profile directory (default: ${DEFAULT_PROFILE})
  -e, --executable P  Chromium executable (default: Playwright's headless Chromium,
                      downloaded on first use)
  -t, --timeout SEC   Answer timeout in seconds (default: 180)
  -v, --verbose       Progress + timings on stderr
  -h, --help          Show this help

Exit codes: 0 ok, 1 error, 2 Gemini replied with an error message.`);
  process.exit(code);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    question: "",
    json: false,
    headed: false,
    verbose: false,
    login: false,
    reseed: false,
    profile: process.env.GEMINI_PROFILE || DEFAULT_PROFILE,
    executable: process.env.GEMINI_CHROMIUM,
    timeoutMs: ANSWER_TIMEOUT_MS,
    list: false,
    delete: [],
    last: false,
    fresh: false,
    transcript: false,
    stream: true,
    color: "auto",
    serverTimeoutMs: DEFAULT_SERVER_TIMEOUT_MS,
    serverTimeoutExplicit: false,
    serve: false,
    noServer: false,
    stopServer: false,
    clearCache: false,
    status: false,
    short: false,
    markdown: false,
    pretty: false,
    browser: false,
  };
  const parts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h": case "--help": usage(0);
      case "-j": case "--json": opts.json = true; break;
      case "-l": case "--list": opts.list = true; break;
      case "-s": case "--search": opts.search = argv[++i] ?? usage(1); break;
      case "--session": opts.session = argv[++i] ?? usage(1); break;
      case "--delete": opts.delete.push(argv[++i] ?? usage(1)); break;
      case "--last": opts.last = true; break;
      case "--new": opts.fresh = true; break;
      case "--transcript": case "--dump": opts.transcript = true; break;
      case "--stream": opts.stream = true; break;
      case "--no-stream": opts.stream = false; break;
      case "--color": {
        const mode = (argv[++i] ?? "").toLowerCase();
        if (mode !== "auto" && mode !== "always" && mode !== "never") usage(1);
        opts.color = mode as ColorMode;
        break;
      }
      case "--headed": opts.headed = true; break;
      case "-v": case "--verbose": opts.verbose = true; break;
      case "--login": opts.login = true; break;
      case "--reseed": opts.reseed = true; break;
      case "--server-timeout": {
        const sec = Number(argv[++i]);
        if (!Number.isFinite(sec) || sec < 0) usage(1);
        opts.serverTimeoutMs = Math.round(sec * 1000);
        opts.serverTimeoutExplicit = true;
        break;
      }
      case "--no-server": opts.noServer = true; break;
      case "--stop-server": opts.stopServer = true; break;
      case "--clear-cache": opts.clearCache = true; break;
      case "--status": opts.status = true; break;
      case "--short": opts.short = true; break;
      case "-m": case "--markdown": opts.markdown = true; break;
      case "-P": case "--pretty": opts.pretty = opts.markdown = true; break;
      case "--chat-file": opts.chatFile = argv[++i] ?? usage(1); break;
      case "--parent": opts.parent = argv[++i] ?? usage(1); break;
      case "--title-for": opts.titleFor = argv[++i] ?? usage(1); break;
      case "--browser": opts.browser = true; break;
      case "--": parts.push(...argv.slice(i + 1)); i = argv.length; break;
      case "--serve": opts.serve = true; break;
      case "-p": case "--profile": opts.profile = argv[++i] ?? usage(1); break;
      case "-e": case "--executable": opts.executable = argv[++i] ?? usage(1); break;
      case "-t": case "--timeout": opts.timeoutMs = (Number(argv[++i]) || 180) * 1000; break;
      default:
        if (a.startsWith("-") && a !== "-") usage(1);
        parts.push(a);
    }
  }
  opts.question = parts.join(" ").trim();
  if (!opts.question && !opts.login && !opts.reseed && !opts.list && !opts.search && !opts.serve && !opts.stopServer && !opts.clearCache && !opts.status && !opts.transcript && !opts.delete.length && !opts.titleFor) {
    if (!process.stdin.isTTY) opts.question = readFileSync(0, "utf8").trim();
    if (!opts.question && !opts.session && !opts.last) usage(1);
  }
  if (opts.session && (opts.last || opts.fresh)) usage(1);
  // A transcript defaults to the most recent chat.
  if (opts.transcript && !opts.session && !opts.last) opts.last = true;
  if (opts.json && opts.stream) opts.stream = false; // keep stdout valid JSON
  // Rendering needs a terminal; piped output gets the markdown source.
  if (opts.json || !process.stdout.isTTY) opts.pretty = false;
  return opts;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const START = Date.now();
const fmtElapsed = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);
/** stderr, held back while the pretty preview owns the screen (it would be
 *  erased by the next redraw), and flushed when the screen is restored. */
let altScreen = false;
const heldErr: string[] = [];
const errWrite = (s: string) => {
  if (altScreen) heldErr.push(s);
  else process.stderr.write(s);
};
const log = (opts: Options, msg: string) => {
  if (opts.logSink) return opts.logSink(msg);
  if (opts.verbose) errWrite(`${dim("[gemini]")} ${dim(`+${fmtElapsed(Date.now() - START)}`)} ${msg}\n`);
};
/** Human-facing diagnostic on stderr, rustc-style. */
const warn = (msg: string) => errWrite(`${warnMessage(msg)}\n`);
const note = (msg: string) => errWrite(`${noteMessage(msg)}\n`);

/** True when a directory holds a usable Firefox session. */
function hasSession(dir: string): boolean {
  return existsSync(join(dir, "cookies.sqlite")) && existsSync(join(dir, "key4.db"));
}

/** Consistent copy of a live SQLite DB; falls back to raw file + WAL copy. */
function copyCookies(src: string, dst: string): void {
  try {
    const db = new Database(src, { readonly: true });
    db.exec(`VACUUM INTO '${dst.replaceAll("'", "''")}'`);
    db.close();
    return;
  } catch {
    // fall through
  }
  copyFileSync(src, dst);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(src + suffix)) copyFileSync(src + suffix, dst + suffix);
  }
}

/** Count cookies matching a WHERE clause on a throwaway copy (live DBs are often locked). */
function cookieCountWhere(dir: string, where: string): number {
  const tmp = join(tmpdir(), `gemini-count-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
  try {
    copyCookies(join(dir, "cookies.sqlite"), tmp);
    const db = new Database(tmp, { readonly: true });
    const row = db.query(`select count(*) as n from moz_cookies where ${where}`).get() as { n?: number } | null;
    db.close();
    return row?.n ?? 0;
  } catch {
    return -1;
  } finally {
    Bun.spawnSync(["rm", "-f", tmp, tmp + "-wal", tmp + "-shm"]);
  }
}

function hasAuthCookies(dir: string): boolean {
  return cookieCountWhere(dir, "host = '.google.com' and name in ('SID','__Secure-1PSID')") !== 0;
}

/** Firefox profiles from profiles.ini, default first. */
function firefoxProfiles(): string[] {
  const base = join(HOME, ".mozilla", "firefox");
  const ini = join(base, "profiles.ini");
  if (!existsSync(ini)) return [];
  const text = readFileSync(ini, "utf8");
  const defaults = [...text.matchAll(/^Default=(.+)$/gm)].map((m) => m[1].trim());
  const paths = [...text.matchAll(/^Path=(.+)$/gm)].map((m) => m[1].trim());
  return [...new Set([...defaults, ...paths])].map((p) => (p.startsWith("/") ? p : join(base, p)));
}

/** The Firefox profile to take Google cookies from: the first one signed in. */
function cookieSource(): string {
  // A session also open in a running browser goes stale here as soon as that
  // browser rotates its cookies, so the dedicated --login profile comes first.
  const candidates = [process.env.GEMINI_COOKIE_SOURCE, LOGIN_PROFILE, MCP_PROFILE, ...firefoxProfiles()].filter(
    (p): p is string => !!p && hasSession(p)
  );
  // Prefer a source that actually carries Google auth cookies; cookie volume
  // alone is misleading (extra jars can shadow the signed-in partition).
  const source = candidates.find(hasAuthCookies) ?? candidates[0];
  if (!source) {
    throw new Error("No Firefox session found to copy Google cookies from.\nLog into Google in Firefox first, or run: gemini.ts --login");
  }
  return source;
}

/** Google cookies of a Firefox profile, in Playwright's format. */
function firefoxGoogleCookies(dir: string): any[] {
  const tmp = join(tmpdir(), `gemini-cookies-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
  try {
    copyCookies(join(dir, "cookies.sqlite"), tmp);
    const db = new Database(tmp, { readonly: true });
    const rows = db
      .query("select name, value, host, path, expiry, isSecure, isHttpOnly, sameSite from moz_cookies where host like '%google.com'")
      .all() as any[];
    db.close();
    return rows.map((r) => {
      const secure = !!r.isSecure;
      const sameSite = ["None", "Lax", "Strict"][r.sameSite] ?? "Lax";
      return {
        name: r.name,
        value: r.value,
        domain: r.host,
        path: r.path || "/",
        // Newer Firefox stores expiry in milliseconds.
        expires: r.expiry > 1e11 ? Math.floor(r.expiry / 1000) : r.expiry,
        secure,
        httpOnly: !!r.isHttpOnly,
        // Chromium rejects SameSite=None without Secure.
        sameSite: sameSite === "None" && !secure ? "Lax" : sameSite,
      };
    });
  } finally {
    rmSync(tmp, { force: true });
    rmSync(tmp + "-wal", { force: true });
    rmSync(tmp + "-shm", { force: true });
  }
}

/** Replace the context's cookies with the Google cookies from Firefox. */
async function seedCookies(context: any, opts: Options, source = cookieSource(), mark = true): Promise<void> {
  const cookies = firefoxGoogleCookies(source);
  await context.clearCookies();
  await context.addCookies(cookies);
  if (mark) writeFileSync(join(opts.profile, SEED_MARKER), `${source}\n${new Date().toISOString()}\n`, { mode: 0o600 });
  log(opts, `imported ${cookies.length} Google cookies from ${source}`);
}

function ensureProfile(opts: Options): void {
  mkdirSync(opts.profile, { recursive: true, mode: 0o700 });
  chmodSync(opts.profile, 0o700);
}

/** One daemon per profile, addressed by a unix socket in the cache dir. */
function socketPath(profile: string): string {
  if (profile === DEFAULT_PROFILE) return join(CACHE_DIR, "server.sock");
  const h = new Bun.CryptoHasher("sha256").update(profile).digest("hex").slice(0, 12);
  return join(CACHE_DIR, `server-${h}.sock`);
}

/* Startup lock: without it, two clients can start two daemons that fight over
 * the same profile and socket. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireDaemonLock(sock: string): boolean {
  const lock = `${sock}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      try {
        const pid = Number(readFileSync(lock, "utf8").trim());
        if (pid && !pidAlive(pid)) {
          rmSync(lock, { force: true });
          continue;
        }
      } catch {}
      return false;
    }
  }
  return false;
}

function releaseDaemonLock(sock: string): void {
  try {
    rmSync(`${sock}.lock`, { force: true });
  } catch {}
}

function daemonPidFromLock(sock: string): number | null {
  try {
    const pid = Number(readFileSync(`${sock}.lock`, "utf8").trim());
    return pid && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/* --------------------------- status helpers --------------------------- */

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatAge(ms: number): string {
  if (ms < 1000) return "just now";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h ? `${h}h` : "", m ? `${m}m` : "", `${sec}s`].filter(Boolean).join("");
}

function pathSize(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      try {
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) total += statSync(p).size;
      } catch {}
    }
  };
  walk(dir);
  return total;
}

function fileInfo(path: string): { exists: boolean; size: number; ageMs: number } {
  try {
    const s = statSync(path);
    return { exists: true, size: s.size, ageMs: Date.now() - s.mtimeMs };
  } catch {
    return { exists: false, size: 0, ageMs: 0 };
  }
}

function playwrightCacheDir(): string | null {
  try {
    const resolved = decodeURIComponent(import.meta.resolve("playwright").replace(/^file:\/\//, ""));
    return resolved.slice(0, resolved.lastIndexOf("/"));
  } catch {
    return null;
  }
}

/** Memory of a process and all its descendants (the daemon's Firefox tree),
 *  as PSS so pages shared between Firefox processes are not counted twice. */
function processTreeMemory(root: number | null): { bytes: number; processes: number } {
  if (!root) return { bytes: 0, processes: 0 };
  const children = new Map<number, number[]>();
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        const list = children.get(ppid);
        if (list) list.push(Number(name));
        else children.set(ppid, [Number(name)]);
      } catch {}
    }
  } catch {
    return { bytes: 0, processes: 0 };
  }
  let kb = 0;
  let processes = 0;
  const todo = [root];
  while (todo.length) {
    const pid = todo.pop()!;
    todo.push(...(children.get(pid) ?? []));
    let mem = 0;
    try {
      mem = Number(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
    } catch {}
    if (!mem) {
      try {
        mem = Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
      } catch {}
    }
    kb += mem;
    processes++;
  }
  return { bytes: kb * 1024, processes };
}

/** "287s", "4m05s", "busy", "no timeout": time until the daemon exits idle. */
function formatIdleLeft(info: any): string {
  if (!info) return "?";
  if (info.busy) return "busy";
  if (info.idleLeftMs == null || info.idleLeftMs < 0) return "no timeout";
  return `${Math.ceil(info.idleLeftMs / 1000)}s`;
}

function browserPidFor(profile: string): number | null {
  try {
    const out = Bun.spawnSync(["pgrep", "-of", "--", `chrom[^ ]* .*--user-data-dir=${profile}( |$)`], { stdout: "pipe" });
    const pid = Number(out.stdout.toString().trim().split("\n")[0]);
    return pid || null;
  } catch {
    return null;
  }
}

/** Send one request to the daemon and return the first reply frame. */
async function queryDaemon(path: string, req: any, timeoutMs = 4_000): Promise<Frame | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (f: Frame | null) => {
      if (settled) return;
      settled = true;
      resolve(f);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    openFrames(path, (f) => {
      if (f.t === "__closed") return done(null);
      if (f.t === "status" || f.t === "fail") {
        clearTimeout(timer);
        done(f.t === "status" ? f : null);
      }
    })
      .then((s) => {
        try {
          s.write(JSON.stringify(req) + "\n");
        } catch {
          done(null);
        }
      })
      .catch(() => done(null));
  });
}

async function showStatus(opts: Options): Promise<void> {
  const sock = socketPath(opts.profile);
  const running = await canConnect(sock);

  // One line for shell prompts: no sign-in probe, no disk walk.
  if (opts.short) {
    const info = running ? (await queryDaemon(sock, { op: "status", quick: true }, 1_500))?.info : null;
    const mem = processTreeMemory(running ? info?.pid ?? daemonPidFromLock(sock) : null);
    const broken = apiBroken();
    if (opts.json) {
      console.log(JSON.stringify({ running, idleLeftMs: info?.idleLeftMs ?? null, busy: !!info?.busy, memoryBytes: mem.bytes, apiBroken: !!broken }));
    } else {
      const line = running ? `${formatIdleLeft(info)} · ${formatBytes(mem.bytes)}` : "off";
      console.log(broken ? `${line} · api broken` : line);
    }
    return;
  }

  const daemon = running ? await queryDaemon(sock, { op: "status" }) : null;
  const info = daemon?.info ?? null;
  const lockPid = daemonPidFromLock(sock);
  const memory = processTreeMemory(running ? info?.pid ?? lockPid : null);
  const cache = fileInfo(SESSIONS_CACHE);
  const cached = readSessionCache();
  const profileSize = existsSync(opts.profile) ? pathSize(opts.profile) : 0;

  const data = {
    backgroundBrowser: {
      running,
      pid: info?.pid ?? lockPid,
      uptimeMs: info?.uptimeMs ?? null,
      idleTimeoutMs: info?.idleMs ?? opts.serverTimeoutMs,
      idleLeftMs: info?.idleLeftMs ?? null,
      memoryBytes: memory.bytes,
      memory: formatBytes(memory.bytes),
      processes: memory.processes,
      booted: info?.booted ?? false,
      busy: info?.busy ?? 0,
      signedIn: info?.signedIn ?? null,
      pageUrl: info?.url ?? null,
      browserPid: running ? browserPidFor(opts.profile) : null,
      socket: sock,
    },
    profile: {
      path: opts.profile,
      exists: existsSync(opts.profile),
      seeded: existsSync(join(opts.profile, SEED_MARKER)),
      sizeBytes: profileSize,
      size: formatBytes(profileSize),
    },
    sessionCache: {
      path: SESSIONS_CACHE,
      exists: cache.exists,
      chats: cached.length,
      sizeBytes: cache.size,
      size: formatBytes(cache.size),
      updated: cache.exists ? formatAge(cache.ageMs) : null,
    },
    webApi: { ...readApiState(), broken: !!apiBroken() },
    browserExecutable: opts.executable ?? findChromiumInstall() ?? null,
    playwright: playwrightCacheDir(),
  };

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const b = data.backgroundBrowser;
  const label = (s: string) => outBold(s.padEnd(19));
  console.log(label("background browser"), b.running ? outBold("running") : "stopped");
  if (b.running) {
    console.log(label("  pid"), `${b.pid}${b.browserPid ? ` (chromium ${b.browserPid})` : ""}`);
    if (b.uptimeMs != null) console.log(label("  uptime"), formatDuration(b.uptimeMs));
    const left = formatIdleLeft(info);
    console.log(label("  idle timeout"), `${b.idleTimeoutMs / 1000}s${info ? ` (${left === "busy" ? "paused, busy" : `${left} left`})` : ""}`);
    console.log(label("  memory"), `${b.memory} (${b.processes} processes)`);
    const auth = b.signedIn === true ? ", signed in" : b.signedIn === false ? ", signed out" : "";
    console.log(label("  state"), `${b.booted ? "browser loaded" : "starting"}${b.busy ? ", busy" : ""}${auth}`);
    if (b.pageUrl) console.log(label("  page"), b.pageUrl);
  }
  console.log(label("socket"), b.socket);
  console.log(
    label("profile"),
    `${data.profile.path} (${data.profile.size}${data.profile.seeded ? ", seeded" : ", empty"})`
  );
  console.log(
    label("session cache"),
    data.sessionCache.exists
      ? `${data.sessionCache.chats} chats, ${data.sessionCache.size}, updated ${data.sessionCache.updated}`
      : "empty"
  );
  const api = data.webApi;
  const apiLine = api.broken
    ? `${outBold("broken")} (failed ${formatAge(Date.now() - api.lastFailure!.at)}): ${api.lastFailure!.reason}`
    : api.lastOk
      ? `ok, last answer ${formatAge(Date.now() - api.lastOk)}`
      : "not used yet";
  console.log(label("web API"), apiLine);
  console.log(label("playwright"), data.playwright ?? "(not cached)");
  console.log(label("chromium"), data.browserExecutable ?? "(not installed yet; downloaded on first use)");
}

/* Session list cached on disk: resolving a title then needs no extra page load. */
const SESSIONS_CACHE = join(CACHE_DIR, "sessions.json");

function readSessionCache(): Session[] {
  try {
    const data = JSON.parse(readFileSync(SESSIONS_CACHE, "utf8"));
    return Array.isArray(data?.sessions) ? data.sessions : [];
  } catch {
    return [];
  }
}

function writeSessionCache(sessions: Session[]): void {
  if (!sessions.length) return;
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    Bun.write(SESSIONS_CACHE, JSON.stringify({ updated: Date.now(), sessions }));
  } catch {}
}

/** Put one chat at the front of the cached list (e.g. a chat just created). */
function upsertSessionCache(chat: Session): void {
  writeSessionCache([chat, ...readSessionCache().filter((s) => s.id !== chat.id)]);
}

/** Id and sidebar title of the chat the page is on. A brand-new chat gets its
 *  title shortly after the first answer, so wait up to `waitMs` for it. */
async function currentChat(page: any, waitMs: number): Promise<{ id: string; title: string } | null> {
  const id = String(page.url()).match(/\/app\/([0-9a-z]+)/i)?.[1];
  if (!id) return null;
  const cached = readSessionCache().find((s) => s.id === id);
  if (cached?.title) return { id, title: cached.title };
  const title: string = await page
    .waitForFunction(
      (id: string) => {
        const a = document.querySelector(`a[href="/app/${id}"]`);
        const t = ((a?.getAttribute("aria-label") || a?.textContent || "") as string).trim().replace(/\s+/g, " ");
        return t || false;
      },
      id,
      { timeout: Math.max(1, waitMs), polling: 200 }
    )
    .then((h: any) => h.jsonValue())
    .catch(() => "");
  if (title) upsertSessionCache({ id, title, url: `${ORIGIN}/app/${id}` });
  return { id, title: title || "" };
}

/** --chat-file: tell a wrapper which chat it is in, as "id<TAB>title". */
/** "id<TAB>title[<TAB>rid<TAB>rcid]": rid/rcid (web API only) let the next
 *  question continue the chat without looking its latest turn up (--parent). */
function writeChatFile(opts: Options, chat: { id?: string; title?: string; rid?: string; rcid?: string } | null | undefined): void {
  if (!opts.chatFile || !chat?.id) return;
  try {
    const fields = [chat.id, (chat.title ?? "").replace(/[\t\n]+/g, " ")];
    if (chat.rid && chat.rcid) fields.push(chat.rid, chat.rcid);
    writeFileSync(opts.chatFile, `${fields.join("\t")}\n`);
  } catch (err: any) {
    warn(`could not write --chat-file: ${err?.message ?? err}`);
  }
}

/** A cached chat whose title matches uniquely, or null if ambiguous/unknown. */
function matchSessionCache(ref: string): Session | null {
  if (/^https?:\/\//i.test(ref) || /^[0-9a-f]{6,}$/i.test(ref)) return null;
  const needle = ref.toLowerCase();
  const hits = readSessionCache().filter((s) => s.title.toLowerCase().includes(needle));
  return hits.length === 1 ? hits[0] : null;
}

/** Playwright's headless Chromium on disk, if it has been downloaded. */
function findChromiumInstall(): string | undefined {
  if (!existsSync(BROWSER_CACHE)) return undefined;
  const rev = readdirSync(BROWSER_CACHE)
    .filter((d) => /^chromium_headless_shell-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
  return rev ? join(BROWSER_CACHE, rev) : undefined;
}

/** Run a launch; if Playwright's browser build is missing, download it once and retry. */
async function withBrowserInstalled<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: any) {
    if (!/Executable doesn't exist|playwright install/i.test(String(err?.message))) throw err;
    let version = "";
    try {
      version = JSON.parse(readFileSync(join(playwrightCacheDir() ?? "", "package.json"), "utf8")).version;
    } catch {}
    note(`downloading Playwright's ${what} (one time)...`);
    const r = Bun.spawnSync(
      [process.execPath, "x", "--package", `playwright${version ? `@${version}` : ""}`, "playwright", "install", what],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (r.exitCode !== 0) {
      throw new Error(`Could not download ${what}: ${r.stderr.toString().trim().slice(-300)}\nRun: bunx playwright install ${what}`);
    }
    return await fn();
  }
}

/** Newest Playwright Firefox build present on disk (used by --login). */
function findFirefoxExecutable(): string | undefined {
  if (!existsSync(BROWSER_CACHE)) return undefined;
  const revs = readdirSync(BROWSER_CACHE)
    .filter((d) => /^firefox-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const rev of revs) {
    const exe = join(BROWSER_CACHE, rev, "firefox", "firefox");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

async function loadPlaywright(opts: Options): Promise<any> {
  try {
    return await import("playwright");
  } catch {
    process.stderr.write(`${dim("[gemini]")} playwright not cached yet, populating bun cache...\n`);
    Bun.spawnSync([process.execPath, "x", "--package", "playwright@1.65.1", "--", "bun", "-e", "0"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      return await import("playwright");
    } catch {
      throw new Error(
        "Playwright is not available.\nRun once with: bunx --package playwright -- bun " + process.argv[1] + ' "question"'
      );
    }
  }
}

async function hasComposer(page: any, timeoutMs = 30_000): Promise<boolean> {
  try {
    await page.getByRole("textbox", { name: "Enter a prompt for Gemini" }).waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

async function loginError(page: any): Promise<Error> {
  const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
  if (/accounts\.google\.com/.test(page.url()) || /sign in/i.test(body)) {
    return new Error("Not signed in to Google. Run: gemini.ts --login  (or --reseed)");
  }
  return new Error(`Gemini UI not ready (url=${page.url()}): ${body}`);
}

async function loadSessions(page: any): Promise<Session[]> {
  await page.waitForSelector('a[href^="/app/"]', { state: "attached", timeout: 15_000 }).catch(() => {});
  const sessions: Session[] = await page.evaluate(() => {
    const seen = new Set<string>();
    const out: any[] = [];
    for (const a of document.querySelectorAll('a[href^="/app/"]')) {
      const href = a.getAttribute("href") || "";
      const m = href.match(/^\/app\/([0-9a-z]+)$/i);
      if (!m) continue;
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        title: ((a.getAttribute("aria-label") || a.textContent || "") as string).trim().replace(/\s+/g, " "),
        url: `https://gemini.google.com/app/${id}`,
      });
    }
    return out;
  });
  writeSessionCache(sessions);
  return sessions;
}

function printSessions(sessions: Session[], opts: Options): void {
  if (opts.json) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  const width = Math.max(...sessions.map((s) => s.id.length), 8);
  for (const s of sessions) console.log(`${outDim(s.id.padEnd(width))}  ${s.title || outDim("(untitled)")}`);
}

type Turn = { role: "user" | "model"; text: string };

/** Every question/answer pair in the current conversation, in order. */
async function readTranscript(page: any, markdown = false): Promise<Turn[]> {
  await page
    .waitForSelector("div.conversation-container", { state: "attached", timeout: 20_000 })
    .catch(() => {});
  if (markdown) await ensureMarkdown(page);
  // Long chats are virtualized: only a window of turns lives in the DOM at a
  // time. Scroll from bottom to top, harvesting each window and merging them
  // into one chronological list before extracting the text.
  return page.evaluate(async (markdown: boolean) => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const md = (window as any).__geminiMd;
    const answerText = (el: any) => (el ? (markdown && md ? md(el) : (el.innerText || "").trim()) : "");
    const containers = () => Array.from(document.querySelectorAll("div.conversation-container"));
    const collapse = (s: string) => (s || "").replace(/\s+/g, " ").trim();

    // Gemini's user-query can hold the question more than once: a screen-reader
    // copy, and a collapsed preview (ending in "…") concatenated with the full
    // text. Recover the full text.
    const ellipsis = /(?:\u2026|\.\.\.)/;
    const clean = (s: string) => {
      let t = (s || "").trim();
      while (/^You said\s+/i.test(t)) t = t.replace(/^You said\s+/i, "").trim();
      const cut = t.search(ellipsis);
      if (cut > 0) {
        const before = collapse(t.slice(0, cut));
        const after = t.slice(cut).replace(/^\s*(?:\u2026|\.\.\.)+\s*/, "").trim();
        if (before && after && collapse(after).startsWith(before)) t = after;
      }
      // Exact duplicate halves (screen-reader + visible copy).
      if (t.length >= 2 && t.length % 2 === 0) {
        const h = t.length / 2;
        if (t.slice(0, h).trim() === t.slice(h).trim()) t = t.slice(0, h).trim();
      }
      return t;
    };

    const readWindow = () =>
      containers()
        .map((c) => {
          const q = clean(((c.querySelector("user-query") as any)?.innerText || "") as string);
          const a = answerText(c.querySelector("model-response message-content"));
          return { q, a };
        })
        .filter((x) => x.q || x.a);

    const scroller = (() => {
      let el: Element | null = containers()[0]?.parentElement ?? null;
      while (el) {
        const cs = getComputedStyle(el);
        if (/(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
        el = el.parentElement;
      }
      return (document.scrollingElement || document.documentElement) as Element;
    })();

    const merged: { q: string; a: string }[] = [];
    const keys = new Set<string>();
    const keyOf = (t: { q: string; a: string }) => `${t.q}\u0000${t.a}`;
    // We scroll upward, so each window is older than the last: overlaps anchor
    // the list and the older turns are prepended, newer tails appended.
    const merge = (win: { q: string; a: string }[]) => {
      if (!win.length) return;
      const ks = win.map(keyOf);
      const firstKnown = ks.findIndex((k) => keys.has(k));
      const split = firstKnown < 0 ? win.length : firstKnown;
      const front: { q: string; a: string }[] = [];
      for (let i = 0; i < split; i++) {
        if (!keys.has(ks[i])) {
          front.push(win[i]);
          keys.add(ks[i]);
        }
      }
      for (const t of front.reverse()) merged.unshift(t);
      for (let i = split; i < win.length; i++) {
        if (!keys.has(ks[i])) {
          merged.push(win[i]);
          keys.add(ks[i]);
        }
      }
    };

    merge(readWindow());
    let guard = 0;
    while (guard++ < 500 && scroller.scrollTop > 0) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight * 0.75);
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await sleep(140);
      merge(readWindow());
    }
    // Settle at the very top so the earliest turns render, then restore.
    for (let i = 0; i < 6; i++) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await sleep(160);
      merge(readWindow());
    }
    scroller.scrollTop = scroller.scrollHeight;

    const out: { role: "user" | "model"; text: string }[] = [];
    for (const t of merged) {
      if (t.q) out.push({ role: "user", text: t.q });
      if (t.a) out.push({ role: "model", text: t.a });
    }
    return out;
  }, markdown);
}

function printTranscript(turns: Turn[], opts: Options, url: string): number {
  if (opts.answerTo !== undefined) {
    // Match the question rather than trusting turn order.
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const q = norm(opts.answerTo);
    const i = turns.findLastIndex((t) => t.role === "user" && norm(t.text) === q);
    const answer = i >= 0 && turns[i + 1]?.role === "model" ? turns[i + 1].text : "";
    if (!answer) throw new Error(`could not find the answer in ${url}; open it with: gemini.ts --session ${url} --transcript`);
    const error = isErrorAnswer(answer);
    if (opts.json) console.log(JSON.stringify({ ok: !error, question: opts.answerTo, answer, error, url, recovered: true }, null, 2));
    else makePrinter(opts).finish(answer);
    if (error) warn("provider returned an error message");
    return error ? 2 : 0;
  }
  if (opts.json) {
    console.log(JSON.stringify({ url, messages: turns }, null, 2));
    return 0;
  }
  if (opts.pretty) {
    const quote = (s: string) => s.replace(/^/gm, "> ").replace(/^> $/gm, ">");
    const doc = turns
      .map((t) => (t.role === "user" ? `## You\n\n${quote(t.text)}` : `## Gemini\n\n${t.text}\n\n---`))
      .join("\n\n");
    renderMarkdown(doc || "*(empty chat)*");
    return 0;
  }
  for (const t of turns) {
    const who = t.role === "user" ? outBold("You") : outBold("Gemini");
    process.stdout.write(`${who}${outDim(":")}\n${t.text}\n\n`);
  }
  return 0;
}

function directSessionUrl(ref: string): string | null {
  if (/^https?:\/\//i.test(ref)) {
    const id = ref.match(/\/app\/([0-9a-z]+)/i)?.[1];
    return id ? `${ORIGIN}/app/${id}` : null;
  }
  if (/^[0-9a-f]{6,}$/i.test(ref)) return `${ORIGIN}/app/${ref}`;
  return null;
}

/** Session list, reloading the app once if the sidebar has not rendered yet. */
async function loadSessionsResilient(page: any, opts: Options): Promise<Session[]> {
  // The sidebar's chat list only appears once the account has loaded.
  log(opts, "waiting for account");
  await page
    .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 20_000 })
    .catch(() => {});
  log(opts, "reading chat list");
  let sessions = await loadSessions(page);
  if (sessions.length) {
    log(opts, `found ${sessions.length} chats`);
    return sessions;
  }
  log(opts, "chat list empty; reloading the app");
  if (!String(page.url()).startsWith(ORIGIN)) {
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  } else {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  }
  if (await hasComposer(page)) sessions = await loadSessions(page);
  log(opts, `found ${sessions.length} chats`);
  return sessions;
}

async function resolveSession(page: any, ref: string, opts: Options): Promise<Session> {
  if (/^https?:\/\//i.test(ref)) {
    const id = ref.match(/\/app\/([0-9a-z]+)/i)?.[1];
    if (!id) throw new Error(`Not a Gemini chat URL: ${ref}`);
    return { id, title: "", url: `${ORIGIN}/app/${id}` };
  }
  if (/^[0-9a-f]{6,}$/i.test(ref)) {
    const sessions = await loadSessionsResilient(page, opts);
    const hit = sessions.find((s) => s.id.toLowerCase().startsWith(ref.toLowerCase()));
    return hit ?? { id: ref, title: "", url: `${ORIGIN}/app/${ref}` };
  }
  const cached = matchSessionCache(ref);
  if (cached) {
    log(opts, `matched "${cached.title}" (${cached.id})`);
    return cached;
  }
  log(opts, "loading chat list");
  const sessions = await loadSessionsResilient(page, opts);
  const needle = ref.toLowerCase();
  const hits = sessions.filter((s) => s.title.toLowerCase().includes(needle));
  if (!hits.length) {
    throw new Error(`No recent chat matches "${ref}". Try: gemini.ts --search "${ref}"`);
  }
  if (hits.length > 1) {
    process.stderr.write(`${warnLabel("warning")}: ${hits.length} chats match "${ref}":\n`);
    printSessions(hits, { ...opts, json: false });
    throw new Error("Be more specific, or pass the chat id");
  }
  log(opts, `matched "${hits[0].title}" (${hits[0].id})`);
  return hits[0];
}

/** Installs window.__geminiMd(el): markdown source for a rendered answer. */
function installMarkdown(): void {
  const w = window as any;
  if (w.__geminiMd) return;

  // UI chrome and anything Gemini itself leaves out of "copy response".
  const SKIP = new Set([
    "BUTTON", "MAT-ICON", "GEM-ICON", "GEM-ICON-BUTTON", "SCRIPT", "STYLE", "SVG", "TEMPLATE",
    "SOURCES-CAROUSEL-INLINE", "SOURCE-FOOTNOTE", "SOURCE-INLINE-CHIP", "SOURCES-LIST",
  ]);
  const skip = (el: Element) =>
    SKIP.has(el.tagName) ||
    el.hasAttribute("hide-from-message-actions") ||
    el.classList.contains("code-block-decoration") ||
    el.classList.contains("cdk-visually-hidden");

  const text = (el: Element) => ((el as any).textContent || "") as string;
  const fence = (code: string) => {
    let f = "```";
    while (code.includes(f)) f += "`";
    return f;
  };
  /** Wrap inline content in a marker, keeping outer spaces outside it. */
  const wrap = (s: string, mark: string) => {
    const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : s;
  };
  const block = (s: string) => `\n\n${s.trim()}\n\n`;
  const indent = (s: string, pad: string) => s.replace(/\n(?=.)/g, `\n${pad}`);
  const cell = (el: Element) => conv(el).replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim();

  const list = (items: Element[], ordered: boolean, start = 1) =>
    block(
      items
        .map((li, i) => {
          const marker = ordered ? `${start + i}. ` : "- ";
          const body = kids(li).trim().replace(/\n{3,}/g, "\n\n");
          return marker + indent(body, " ".repeat(marker.length));
        })
        .join("\n")
    );

  const kids = (el: Node): string => Array.from(el.childNodes).map(conv).join("");

  function conv(n: Node): string {
    if (n.nodeType === 3) {
      const t = n.nodeValue || "";
      if (!/\S/.test(t)) return t.length ? " " : "";
      // Gemini renders paragraphs pre-wrap: a newline in text is a line break.
      return t.replace(/[ \t]*\n[ \t]*/g, "  \n").replace(/[ \t]+/g, " ");
    }
    if (n.nodeType !== 1) return "";
    const el = n as Element;
    if (skip(el)) return "";
    const tag = el.tagName;

    const math = el.getAttribute("data-math");
    if (math != null) {
      return el.classList.contains("math-block") || tag === "DIV" ? block(`$$\n${math}\n$$`) : `$${math}$`;
    }
    if (el.classList.contains("callout-container")) {
      const title = el.querySelector(".callout-title");
      const body = Array.from(el.querySelectorAll(".callout-content > :not(.callout-title)")).map(conv).join("");
      const inner = (title ? `**${text(title).trim()}**\n\n` : "") + body.trim();
      return block(inner.replace(/^/gm, "> ").replace(/^> $/gm, ">"));
    }
    if (el.classList.contains("sequence-container")) {
      const steps = Array.from(el.querySelectorAll(".sequence-event"));
      return block(
        steps
          .map((s, i) => {
            const title = text(s.querySelector(".sequence-event-title") || s).trim();
            const sub = s.querySelector(".sequence-event-subtitle");
            const desc = s.querySelector(".sequence-event-description");
            const body = desc
              ? Array.from(desc.childNodes)
                  .filter((c) => !(c as Element).classList?.contains("only-show-to-message-actions"))
                  .map(conv)
                  .join("")
                  .trim()
                  .replace(/\n{3,}/g, "\n\n")
              : "";
            const head = `${i + 1}. **${title}**${sub ? ` *(${text(sub).trim()})*` : ""}`;
            return body ? `${head}\n\n   ${indent(body, "   ")}` : head;
          })
          .join("\n\n")
      );
    }
    if (tag === "ELICITATIONS") {
      const head = el.querySelector(".elicitations-message");
      const items = Array.from(el.querySelectorAll(".elicitation-label")).map((l) => `- ${text(l).trim()}`);
      if (!items.length) return "";
      return block(`${head ? `*${text(head).trim()}*\n\n` : ""}${items.join("\n")}`);
    }

    switch (tag) {
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return block(`${"#".repeat(Number(tag[1]))} ${kids(el).replace(/\s+/g, " ").trim()}`);
      case "P":
        return block(kids(el));
      case "BR":
        return "  \n";
      case "HR":
        return block("---");
      case "B": case "STRONG":
        return wrap(kids(el), "**");
      case "I": case "EM":
        return wrap(kids(el), "*");
      case "S": case "DEL": case "STRIKE":
        return wrap(kids(el), "~~");
      case "CODE": {
        const t = text(el);
        const tick = t.includes("`") ? "``" : "`";
        return t ? `${tick}${t}${tick}` : "";
      }
      case "PRE": {
        const code = text(el).replace(/\n+$/, "");
        const host = el.closest("code-block");
        const label = host?.querySelector(".code-block-decoration > span");
        const cls = el.querySelector("code")?.className.match(/language-([\w+#-]+)/)?.[1];
        const lang = (cls || (label ? text(label).trim() : "")).toLowerCase().replace(/\s+/g, "");
        const f = fence(code);
        return block(`${f}${lang}\n${code}\n${f}`);
      }
      case "A": {
        const href = el.getAttribute("href") || "";
        const label = kids(el).trim();
        if (!href || href.startsWith("javascript:")) return label;
        return label && label !== href ? `[${label}](${href})` : `<${href}>`;
      }
      case "IMG": {
        const alt = el.getAttribute("alt") || "";
        const src = el.getAttribute("src") || "";
        return src.startsWith("http") ? `![${alt}](${src})` : alt;
      }
      case "UL":
        return list(Array.from(el.children).filter((c) => c.tagName === "LI"), false);
      case "OL":
        return list(
          Array.from(el.children).filter((c) => c.tagName === "LI"),
          true,
          Number(el.getAttribute("start")) || 1
        );
      case "BLOCKQUOTE":
        return block(kids(el).trim().replace(/^/gm, "> ").replace(/^> $/gm, ">"));
      case "TABLE": {
        const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH").map(cell)
        );
        if (!rows.length) return "";
        const width = Math.max(...rows.map((r) => r.length));
        const line = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].join(" | ")} |`;
        return block([line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n"));
      }
      default:
        return kids(el);
    }
  }

  w.__geminiMd = (root: Element) =>
    conv(root)
      .replace(/^[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
}

/** The converter lives on window, so install it again after any navigation. */
async function ensureMarkdown(page: any): Promise<void> {
  await page.evaluate(installMarkdown).catch(() => {});
}

type StreamState = {
  printed: string;
  latest: string;
};

/** Punctuation-insensitive key used to recognise the submitted question. */
function questionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 40);
}

/** Normalised key + finder, duplicated into the page (no window state to lose). */
function countMatchingTurns(page: any, key: string): Promise<number> {
  return page.evaluate((k: string) => {
    const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    let n = 0;
    for (const c of document.querySelectorAll("div.conversation-container")) {
      const q = c.querySelector("user-query");
      if (q && norm((q as any).innerText).includes(k)) n++;
    }
    return n;
  }, key);
}

/** Attach a MutationObserver + binding that pushes message text on every change.
 *  Only the turn answering `key` is reported, so old answers are ignored. */
async function attachStream(
  page: any,
  name: string,
  onText: (text: string) => void,
  key: string,
  baseline: number,
  markdown: boolean
): Promise<void> {
  await page.exposeBinding(name, (_src: any, text: string) => onText(text));
  await page.evaluate(
    ({ emitName, key, baseline, markdown }: { emitName: string; key: string; baseline: number; markdown: boolean }) => {
      const w = window as any;
      if (w.__geminiObs) w.__geminiObs.disconnect();
      w.__geminiWait = null;
      const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const findTurn = (k: string, b: number) => {
        const hits: Element[] = [];
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(k)) hits.push(c);
        }
        return hits.length > b ? hits[hits.length - 1] : null;
      };
      const read = () => {
        const turn = findTurn(key, baseline);
        const mc = turn ? turn.querySelector("model-response message-content") : null;
        // Emit nothing until our turn exists: never print a previous answer.
        if (mc) w[emitName](markdown && w.__geminiMd ? w.__geminiMd(mc) : (mc.innerText || "").trim());
      };
      let pending = false;
      const schedule = () => {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          read();
        });
      };
      w.__geminiObs = new MutationObserver(schedule);
      w.__geminiObs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      read();
    },
    { emitName: name, key, baseline, markdown }
  );
}

/* ------------------------------------------------------------------ *
 * Pretty output: while the answer streams, a live preview of its tail
 * is drawn on the terminal's alternate screen; once it is complete the
 * screen is restored and the whole answer is rendered as markdown into
 * the normal scrollback.
 * ------------------------------------------------------------------ */

function enterAltScreen(): void {
  if (altScreen) return;
  altScreen = true;
  process.stdout.write("\x1b[?1049h\x1b[?25l");
}
function leaveAltScreen(): void {
  if (!altScreen) return;
  altScreen = false;
  process.stdout.write("\x1b[?25h\x1b[?1049l");
  if (heldErr.length) process.stderr.write(heldErr.splice(0).join(""));
}
process.on("exit", leaveAltScreen);

/** Renderer for markdown on this terminal: GEMINI_RENDERER, else glow, else mq-view. */
function rendererCommand(): string[] | null {
  const custom = process.env.GEMINI_RENDERER?.trim();
  if (custom) return custom.split(/\s+/);
  const cols = process.stdout.columns || 80;
  if (Bun.which("glow")) return ["glow", "-w", String(Math.min(cols, 120)), "-"];
  if (Bun.which("mq-view")) return ["mq-view"];
  return null;
}

function renderMarkdown(md: string): void {
  const cmd = rendererCommand();
  if (cmd) {
    try {
      // Once it has started it may have written part of the answer, so a
      // failing renderer is not followed by a second, raw copy.
      Bun.spawnSync(cmd, { stdin: Buffer.from(md + "\n"), stdout: "inherit", stderr: "inherit" });
      return;
    } catch {}
  }
  process.stdout.write(md + "\n");
}

/** Redraw the alternate screen with as much of the answer's tail as fits. */
function drawPreview(text: string, startedAt: number): void {
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const budget = Math.max(1, rows - 2);
  const lines = text.split("\n");
  const shown: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const h = Math.max(1, Math.ceil(Bun.stringWidth(lines[i]) / cols));
    if (used + h > budget) {
      // A paragraph taller than the screen: show the end of it.
      if (!shown.length) shown.push(lines[i].slice(-budget * cols));
      break;
    }
    shown.unshift(lines[i]);
    used += h;
  }
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  const header = outDim(`gemini · ${secs}s · ${text.length} chars`);
  process.stdout.write(`\x1b[H\x1b[J${header}\n\n${shown.join("\n")}`);
}

function makePrinter(opts: Options) {
  if (opts.pretty) return makePrettyPrinter(opts);
  // Markdown changes before its closing markers (fences, **, tables), so it
  // cannot be streamed as appended deltas: print it once, complete.
  if (!opts.stream || opts.markdown) {
    const state: StreamState = { printed: "", latest: "" };
    return {
      state,
      push: (text: string) => {
        state.latest = text;
      },
      finish: (final: string) => {
        state.latest = state.printed = final;
        if (!opts.json && final) process.stdout.write(final + "\n");
      },
      cancel: () => {},
      endLine: () => {},
    };
  }
  const state: StreamState = { printed: "", latest: "" };
  const sink = opts.json ? process.stderr : process.stdout;
  const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
  const commonPrefix = (a: string, b: string) => {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    return i;
  };
  // Print only what is new. Gemini re-renders markdown as it streams, so a
  // revision that differs only in whitespace is ignored, and a revision that
  // only appends (modulo whitespace) prints just the appended part.
  const emit = (text: string) => {
    state.latest = text;
    if (!opts.stream) return;
    if (text === state.printed) return;
    const cp = collapse(state.printed);
    const ct = collapse(text);
    if (ct === cp) {
      state.printed = text;
      return;
    }
    if (text.startsWith(state.printed)) {
      const delta = text.slice(state.printed.length);
      if (delta) sink.write(delta);
      state.printed = text;
      return;
    }
    if (state.printed.startsWith(text)) {
      state.printed = text;
      return;
    }
    if (cp.length > 0 && ct.startsWith(cp)) {
      // Whitespace changed, then more was appended: print only the new tail.
      let seen = 0;
      let i = 0;
      while (i < text.length && seen < cp.length) {
        if (!/\s/.test(text[i])) seen++;
        i++;
      }
      const delta = text.slice(i);
      if (delta) sink.write(delta);
      state.printed = text;
      return;
    }
    const c = commonPrefix(state.printed, text);
    if (c >= 24) sink.write("\n" + text.slice(c));
    else sink.write((state.printed ? "\n" : "") + text);
    state.printed = text;
  };
  return {
    state,
    push: emit,
    finish: (final: string) => {
      emit(final);
      if (opts.stream) {
        if (opts.json) process.stderr.write("\n");
        else process.stdout.write("\n");
      }
      state.printed = final;
    },
    /** Stop without finishing (nothing to do for plain streaming). */
    cancel: () => {},
    /** Another printer takes over: end the half-printed line, if any. */
    endLine: () => {
      if (state.printed) sink.write("\n");
      state.printed = "";
    },
  };
}

function makePrettyPrinter(opts: Options) {
  const state: StreamState = { printed: "", latest: "" };
  const startedAt = Date.now();
  let timer: any = null;
  let lastDraw = 0;
  const draw = () => {
    timer = null;
    lastDraw = Date.now();
    drawPreview(state.latest, startedAt);
  };
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.once(sig, () => {
      leaveAltScreen();
      process.exit(code);
    });
  }
  return {
    state,
    push: (text: string) => {
      state.latest = text;
      if (!opts.stream || !text) return;
      enterAltScreen();
      if (!timer) timer = setTimeout(draw, Math.max(0, 80 - (Date.now() - lastDraw)));
    },
    finish: (final: string) => {
      if (timer) clearTimeout(timer);
      timer = null;
      leaveAltScreen();
      state.latest = state.printed = final;
      if (final) renderMarkdown(final);
    },
    /** Stop without finishing: no redraw may land after the screen is restored. */
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      leaveAltScreen();
    },
    endLine: () => {},
  };
}

/**
 * Completion detection, checked on every animation frame:
 *   1. The "Stop response" control is present while generating and gone when
 *      done. A transient disappearance during a re-render must not count, so
 *      the turn is only final once Stop has been gone continuously.
 *   2. The certificate is the turn's feedback row (thumbs up/down, "Redo"):
 *      when it appears, the answer is final. The text-stability timer is kept
 *      only as a long safety net for responses that never render that row.
 * Always reads from the turn that matches `key`, never from an older answer.
 */
async function waitForAnswer(
  page: any,
  timeoutMs: number,
  key: string,
  baseline: number,
  markdown = false
): Promise<string> {
  let settled = false;
  await page
    .waitForFunction(
      ({ stableMs, key, baseline }: { stableMs: number; key: string; baseline: number }) => {
        const w = window as any;
        const visible = (el: Element | null) => {
          if (!el) return false;
          const r = (el as any).getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
        };
        const stop = visible(document.querySelector('[aria-label="Stop response"]'));
        // Presence-or-visibility: a hover-gated (opacity:0) or mid-render
        // (zero-size) control still counts, so the certificate can't be missed.
        const shown = (el: Element | null) => {
          if (!el) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden";
        };
        const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const hits: Element[] = [];
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(key)) hits.push(c);
        }
        const turn = hits.length > baseline ? hits[hits.length - 1] : null;
        const mc = turn ? turn.querySelector("model-response message-content") : null;
        const text = mc ? (mc.innerText || "").trim() : "";
        // The feedback row (thumbs up/down, "Redo") is the completion certificate.
        const feedback =
          !!turn &&
          [...turn.querySelectorAll("button")].some(
            (b) => shown(b) && /^(good response|bad response|redo)$/i.test(b.getAttribute("aria-label") || "")
          );
        const st =
          w.__geminiWait || (w.__geminiWait = { text: "", since: performance.now(), seenStop: false, stopGoneSince: 0 });
        if (text !== st.text) {
          st.text = text;
          st.since = performance.now();
        }
        if (stop) {
          st.seenStop = true;
          st.stopGoneSince = 0;
        } else if (st.seenStop && !st.stopGoneSince) {
          st.stopGoneSince = performance.now();
        }
        if (stop || !text) return false;
        if (feedback) return true;
        // Safety net only, for responses that never render a feedback row: after
        // a Stop was seen, require it gone AND the text frozen for a while, so a
        // transient Stop-button flicker during re-render can't end the turn early.
        if (st.seenStop) {
          const held = performance.now() - st.stopGoneSince;
          return st.stopGoneSince > 0 && held >= 4_000 && performance.now() - st.since >= 4_000;
        }
        // Never saw a Stop control (cached/fast answer): short text-stability wait.
        return performance.now() - st.since >= stableMs;
      },
      { stableMs: STABLE_MS, key, baseline },
      { polling: "raf", timeout: timeoutMs }
    )
    .then(() => {
      settled = true;
    })
    .catch(() => {});

  if (!settled) {
    const stillStreaming = await page.evaluate(() => {
      const el = document.querySelector('[aria-label="Stop response"]');
      if (!el) return false;
      const r = (el as any).getBoundingClientRect();
      const cs = getComputedStyle(el);
      return !(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden";
    });
    if (stillStreaming) {
      throw new Error(`Gemini did not finish within ${Math.round(timeoutMs / 1000)}s (raise --timeout)`);
    }
    throw new Error("Could not find the answer for this question (submit may have failed)");
  }

  // Let the final render settle for two frames.
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

  return page.evaluate(
    ({ key, baseline, markdown }: { key: string; baseline: number; markdown: boolean }) => {
      const md = (window as any).__geminiMd;
      const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const hits: Element[] = [];
      for (const c of document.querySelectorAll("div.conversation-container")) {
        const q = c.querySelector("user-query");
        if (q && norm((q as any).innerText).includes(key)) hits.push(c);
      }
      const turn = hits.length > baseline ? hits[hits.length - 1] : null;
      const mc = turn ? turn.querySelector("model-response message-content") : null;
      if (!mc) return "";
      return markdown && md ? md(mc) : (mc.innerText || "").trim();
    },
    { key, baseline, markdown }
  );
}

const STOP_PRESENT = `() => {
  const el = document.querySelector('[aria-label="Stop response"]');
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return !(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden";
}`;

/** A timed-out or abandoned request may still be generating; reset the page. */
/** Wait, without stopping it, until Gemini finishes writing an answer. */
async function waitForGeneration(page: any, timeoutMs: number): Promise<void> {
  await page.waitForFunction(`() => !(${STOP_PRESENT})()`, null, { polling: 500, timeout: timeoutMs }).catch(() => {});
}

async function ensurePageIdle(page: any, opts?: Options): Promise<void> {
  const stopPresent = () => page.evaluate(STOP_PRESENT).catch(() => false);
  if (!(await stopPresent())) return;
  if (opts) log(opts, "clearing a leftover generation (stop button present)");

  // Ask Gemini to stop, then give it a moment to unwind.
  await page.click('[aria-label="Stop response"]').catch(() => {});
  const cleared = await page
    .waitForFunction(`() => !(${STOP_PRESENT})()`, null, { polling: "raf", timeout: 8_000 })
    .then(() => true)
    .catch(() => false);
  if (cleared) return;

  // Still stuck: reload, then fall back to a clean chat.
  if (opts) log(opts, "generation stuck; reloading the page");
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  if (!(await stopPresent())) return;
  if (opts) log(opts, "still stuck; opening a new chat");
  await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
}

type Sink = {
  push: (text: string) => void;
  finish: (text: string) => void;
};

async function ask(page: any, question: string, opts: Options, t0: number, sink?: Sink) {
  // Clear any leftover generation from a previous, abandoned request.
  await ensurePageIdle(page, opts);

  const box = page.getByRole("textbox", { name: "Enter a prompt for Gemini" });
  log(opts, "waiting for composer");
  await box.waitFor({ state: "visible", timeout: 45_000 });
  if ((await box.innerText()).trim().length > 0) await box.fill("");

  const key = questionKey(question);
  // How many turns already match this question (normally 0).
  const baseline = await countMatchingTurns(page, key);

  if (opts.markdown) await ensureMarkdown(page);
  const out = sink ?? makePrinter(opts);
  let firstToken = 0;
  await attachStream(
    page,
    `__geminiEmit${process.pid}_${Math.random().toString(36).slice(2)}`,
    (text: string) => {
      if (!firstToken && text) {
        firstToken = Date.now();
        log(opts, `first tokens after ${firstToken - t0}ms`);
      }
      out.push(text);
    },
    key,
    baseline,
    opts.markdown
  );

  log(opts, "submitting");
  await box.fill(question);
  await box.press("Enter");

  // Confirm the request actually left: our turn exists or Gemini is working.
  const started = await page
    .waitForFunction(
      (key: string) => {
        const el = document.querySelector('[aria-label="Stop response"]');
        if (el) {
          const r = (el as any).getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (!(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden") return true;
        }
        const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(key)) return true;
        }
        return false;
      },
      key,
      { polling: "raf", timeout: 20_000 }
    )
    .then(() => true)
    .catch(() => false);
  if (!started) throw new Error("Gemini never started answering (submit failed?)");
  log(opts, "request accepted; waiting for the answer");

  const answer = await waitForAnswer(page, opts.timeoutMs, key, baseline, opts.markdown);
  log(opts, `answer complete (${answer.length} chars)`);
  out.finish(answer);
  return { answer, ms: Date.now() - t0 };
}

/** One quiet retry; provider hiccups are common on the free tier. */
async function askWithRetry(page: any, question: string, opts: Options, t0: number, sink?: Sink) {
  let { answer, ms } = await ask(page, question, opts, t0, sink);
  let error = !answer.trim() || isErrorAnswer(answer);
  if (error) {
    log(opts, "provider returned an error (or nothing), retrying once");
    await sleep(500);
    ({ answer, ms } = await ask(page, question, opts, t0, sink));
    error = !answer.trim() || isErrorAnswer(answer);
  }
  return { answer, error, ms };
}

function isErrorAnswer(text: string): boolean {
  // Gemini's canned failures: a short reply that opens with one of them.
  const t = text.trim();
  return t.length < 200 && /^(?:(?:sorry|hmm|oops)[,.!]?\s*)?(?:I seem to be encountering an error|I encountered an error|I'm having a hard time|something went wrong)/i.test(t);
}

const VIEWPORT = { width: 1280, height: 900 };

/** Persistent headless Chromium on the profile, seeded with Google cookies
 *  from Firefox the first time (or on --reseed). */
async function launch(pw: any, opts: Options): Promise<any> {
  const what = opts.headed ? "chromium" : "chromium-headless-shell";
  const launchOpts = {
    headless: !opts.headed,
    executablePath: opts.executable,
    viewport: VIEWPORT,
    // Left alone, the HTTP cache grows to hundreds of MB on disk.
    args: ["--disk-cache-size=67108864"],
  };
  // Headless Chromium does not lock its profile, and two browsers writing one
  // cookie database can corrupt it: if one already runs (the daemon, during
  // --no-server), use a throwaway context instead.
  let context: any;
  if (!browserPidFor(opts.profile)) {
    context = await withBrowserInstalled(what, () => pw.chromium.launchPersistentContext(opts.profile, launchOpts));
  } else {
    log(opts, "profile is in use, using a temporary context");
    const { viewport: _v, ...browserOpts } = launchOpts;
    const browser = await pw.chromium.launch(browserOpts);
    context = await browser.newContext({ viewport: VIEWPORT });
    context.on("close", () => void browser.close().catch(() => {}));
    await seedCookies(context, opts, opts.cookieSource, false);
    return context;
  }
  if (opts.reseed || !existsSync(join(opts.profile, SEED_MARKER))) {
    await seedCookies(context, opts, opts.cookieSource);
  }
  return context;
}

async function startContext(opts: Options, t0: number): Promise<{ context: any; page: any }> {
  ensureProfile(opts);
  log(opts, "loading playwright");
  const pw = await loadPlaywright(opts);
  log(opts, "launching chromium");
  const context = await launch(pw, opts);
  log(opts, `browser ready in ${Date.now() - t0}ms`);
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}

/** --login: sign in to Google in a visible Firefox window (headless Chromium
 *  has none), then import that session into the Chromium profile. */
async function login(opts: Options): Promise<number> {
  await stopServer(opts);
  const { firefox } = await loadPlaywright(opts);
  mkdirSync(LOGIN_PROFILE, { recursive: true, mode: 0o700 });
  const ctx = await withBrowserInstalled("firefox", () =>
    firefox.launchPersistentContext(LOGIN_PROFILE, {
      headless: false,
      executablePath: findFirefoxExecutable(),
      viewport: VIEWPORT,
    })
  );
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    note("Sign in to Google in the opened window; waiting for Gemini...");
    await page.bringToFront().catch(() => {});
    const signedIn = await page
      .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 300_000 })
      .then(() => true)
      .catch(() => false);
    if (!signedIn) throw await loginError(page);
  } finally {
    await ctx.close().catch(() => {});
  }
  ensureProfile(opts);
  const pw = await loadPlaywright(opts);
  const chromium = await launch(pw, { ...opts, headed: false, reseed: true, cookieSource: LOGIN_PROFILE });
  await chromium.close().catch(() => {});
  note("Session saved.");
  return 0;
}

async function requireSignIn(page: any): Promise<void> {
  const signedIn = await page
    .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!signedIn) {
    throw new Error("History and session commands need a signed-in profile. Run: gemini.ts --login");
  }
}

/** Navigate the shared page to the chat requested by a call.
 *  With no --session/--last, a clean chat is the default. */
async function goToRequestedChat(
  page: any,
  req: { session?: string; last?: boolean; fresh?: boolean },
  opts: Options
): Promise<void> {
  // A brand-new page has no sidebar; load Gemini so titles can be resolved.
  if (!String(page.url()).startsWith(ORIGIN)) {
    log(opts, "opening gemini");
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  // Wait for the app (and its sidebar) before trying to resolve a title.
  log(opts, "waiting for composer");
  if (!(await hasComposer(page))) throw await loginError(page);
  let target: string | null = NEW_CHAT_URL;
  if (req.session) {
    target = directSessionUrl(req.session) ?? (await resolveSession(page, req.session, opts)).url;
  } else if (req.last) {
    log(opts, "loading chat list");
    const sessions = await loadSessionsResilient(page, opts);
    if (!sessions.length) throw new Error("No recent chats found");
    target = sessions[0].url;
    log(opts, `using last chat: ${sessions[0].title} (${sessions[0].id})`);
  }
  if (target && target !== page.url()) {
    log(opts, `opening chat ${target}`);
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const id = target.match(/\/app\/([0-9a-z]+)/i)?.[1];
    if (id) await requireChatOpened(page, id);
  }
}

/** Gemini answers an unknown chat id by quietly opening a new chat, where a
 *  question would land in the wrong place: fail instead. */
async function requireChatOpened(page: any, id: string): Promise<void> {
  const state = await page
    .waitForFunction(
      (id: string) => (location.pathname !== `/app/${id}` ? "moved" : document.querySelector("user-query") ? "ok" : false),
      id,
      { timeout: 15_000, polling: 200 }
    )
    .then((h: any) => h.jsonValue())
    .catch(() => "slow");
  if (state === "moved") throw new Error(`chat ${id} was not found (Gemini opened a new chat instead); see --list`);
}

async function runDirect(opts: Options, t0: number): Promise<number> {
  const { context, page } = await startContext(opts, t0);
  let exitCode = 0;
  try {
    const directUrl = opts.session ? directSessionUrl(opts.session) : null;
    log(opts, `opening ${directUrl ?? NEW_CHAT_URL}`);
    await page.goto(directUrl ?? NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    log(opts, `page loaded in ${Date.now() - t0}ms`);

    log(opts, "waiting for composer");
    if (!(await hasComposer(page))) throw await loginError(page);
    log(opts, `composer ready in ${Date.now() - t0}ms`);

    if (opts.list || opts.search || opts.session || opts.last) {
      log(opts, "checking sign-in");
      await requireSignIn(page);
    }

    if (opts.list || opts.search) {
      log(opts, "loading chat list");
      let sessions = await loadSessionsResilient(page, opts);
      if (opts.search) {
        const needle = opts.search.toLowerCase();
        sessions = sessions.filter((s) => s.title.toLowerCase().includes(needle));
        if (!sessions.length && !opts.json) warn(`no recent chat matches "${opts.search}"`);
      }
      printSessions(sessions, opts);
      return 0;
    }

    await goToRequestedChat(page, opts, opts);
    if (!(await hasComposer(page))) throw await loginError(page);

    if (opts.transcript) {
      if (opts.answerTo !== undefined) await waitForGeneration(page, opts.timeoutMs);
      log(opts, "reading transcript");
      const turns = await readTranscript(page, opts.markdown);
      const code = printTranscript(turns, opts, page.url());
      if (opts.chatFile) writeChatFile(opts, await currentChat(page, 300));
      log(opts, `transcript: ${turns.length} messages`);
      return code;
    }

    if (!opts.question) {
      if (opts.chatFile) writeChatFile(opts, await currentChat(page, 300));
      // Session switch with no question: report where we landed.
      if (opts.json) console.log(JSON.stringify({ url: page.url() }, null, 2));
      else console.log(page.url());
      return 0;
    }

    const { answer, error } = await askWithRetry(page, opts.question, opts, t0);
    if (opts.chatFile) writeChatFile(opts, await currentChat(page, opts.session || opts.last ? 500 : 3_000));

    if (opts.json) {
      console.log(
        JSON.stringify(
          { ok: !error, question: opts.question, answer, error, ms: Date.now() - t0, chars: answer.length, url: page.url() },
          null,
          2
        )
      );
    }

    if (error) {
      warn("provider returned an error message");
      exitCode = 2;
    }
    log(opts, `done in ${Date.now() - t0}ms total`);
    return exitCode;
  } finally {
    await context.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * Web API: Gemini's own web endpoints, called with the cookies of the
 * Chromium profile and no browser (~25 MB and ~1 s of setup instead of
 * ~500 MB). Ported from the gemini-webapi Python library. Requests and
 * replies are undocumented positional arrays, so any failure falls back to
 * the browser, and a reply in an unknown shape is announced loudly.
 *
 * Once Gemini has accepted a question it is never asked again: the answer
 * is read back instead (through this API, else through the browser).
 * ------------------------------------------------------------------ */

const API_REFERENCE = "https://github.com/HanaokaYuzu/Gemini-API";
const API_STATE = join(CACHE_DIR, "api-state.json");
const API_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
  Origin: ORIGIN,
  Referer: `${ORIGIN}/`,
};
/** `sentTo` for a question Gemini accepted before naming its new chat. */
const API_NEW_CHAT = "new";
/** How long recovery waits for an accepted question's answer to complete. */
const API_RECOVER_WAIT_MS = 60_000;

/**
 * auth:   the borrowed session needs the browser to refresh it (expected now
 *         and then; the browser fallback refreshes it as a side effect)
 * net:    network trouble or a server error; worth a retry later
 * skip:   a request this client does not handle (unknown chat, an answer
 *         with no text, keyring-encrypted cookies); not a breakage
 * format: Gemini answered, but not in a shape this client knows: Google
 *         changed something and this section needs updating
 * lost:   (recovery only) Gemini did not keep the question, so asking it
 *         again is safe
 * `sentTo` (a chat id, or API_NEW_CHAT) is set once Gemini may have the
 * question, so it must not be asked again.
 */
type ApiFailKind = "auth" | "net" | "skip" | "format" | "lost";
class ApiFail extends Error {
  constructor(readonly kind: ApiFailKind, message: string, readonly sentTo = "") {
    super(message);
  }
}

/** Test hook: GEMINI_API_FAULT=auth|net|format|sent|sent-browser makes that
 *  failure happen (sent: after Gemini has the question; sent-browser: and the
 *  API cannot read the answer back either). */
function apiFault(stage: "start" | "sent" | "read", chatId = ""): void {
  const f = process.env.GEMINI_API_FAULT;
  if (!f) return;
  if (stage === "start" && (f === "auth" || f === "net" || f === "format")) {
    throw new ApiFail(f, `simulated ${f} failure (GEMINI_API_FAULT)`);
  }
  if (stage === "sent" && f.startsWith("sent")) throw new ApiFail("format", "simulated failure after sending (GEMINI_API_FAULT)", chatId);
  if (stage === "read" && f === "sent-browser") throw new ApiFail("format", "simulated read failure (GEMINI_API_FAULT)");
}

type ApiCookie = { name: string; value: string; host: string };
type ApiJar = Map<string, ApiCookie>;
/** `cached`: the tokens came from api-state.json, not a fresh app page. */
type ApiSession = { jar: ApiJar; at: string; bl: string; fsid: string; hl: string; reqid: number; cached?: boolean };

/** Google cookies of the Chromium profile, decrypted. Never logged. */
function apiCookies(profile: string): ApiJar {
  const src = join(profile, "Default", "Cookies");
  if (!existsSync(src)) throw new ApiFail("auth", "the Chromium profile has no cookies yet");
  // A private (0700) directory: the copy holds the session in the clear.
  const dir = mkdtempSync(join(tmpdir(), "gemini-api-"));
  const jar: ApiJar = new Map();
  try {
    const tmp = join(dir, "cookies.sqlite");
    copyCookies(src, tmp);
    const db = new Database(tmp, { readonly: true });
    const rows = db
      .query(
        "select host_key, name, value, encrypted_value, expires_utc from cookies where host_key in ('.google.com', 'gemini.google.com', '.gemini.google.com')"
      )
      .all() as { host_key: string; name: string; value: string; encrypted_value: Uint8Array | null; expires_utc: number | bigint }[];
    db.close();
    // Playwright's Chromium uses the "basic" password store: a fixed key.
    const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
    const nowChrome = (Date.now() + 11_644_473_600_000) * 1000; // µs since 1601
    for (const r of rows) {
      const exp = Number(r.expires_utc);
      if (exp && exp < nowChrome) continue;
      let value = r.value;
      const enc = Buffer.from(r.encrypted_value ?? new Uint8Array());
      if (enc.length) {
        const version = enc.subarray(0, 3).toString();
        // v11 = encrypted with the desktop keyring (a profile from a real Chrome).
        if (version !== "v10") throw new ApiFail("skip", `cookies are encrypted as "${version}" (only "v10" is supported)`);
        const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
        const plain = Buffer.concat([d.update(enc.subarray(3)), d.final()]);
        // Newer Chromium prefixes the value with SHA-256 of the host.
        const hostHash = createHash("sha256").update(r.host_key).digest();
        value = (plain.subarray(0, 32).equals(hostHash) ? plain.subarray(32) : plain).toString("utf8");
      }
      if (value) jar.set(`${r.host_key}|${r.name}`, { name: r.name, value, host: r.host_key });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (![...jar.values()].some((c) => c.name === "__Secure-1PSID")) {
    throw new ApiFail("auth", "the Chromium profile is not signed in");
  }
  return jar;
}

/** The Cookie header a browser would send to `host`: ".google.com" cookies go
 *  to every Google host, host-only ones ("gemini.google.com") only there.
 *  Extra cookies are not harmless: lh3.google.com hands out image links that
 *  fail when it also gets Gemini's host-only cookies. */
function apiCookieHeader(jar: ApiJar, host: string): string {
  const matches = (c: ApiCookie) => (c.host.startsWith(".") ? host === c.host.slice(1) || host.endsWith(c.host) : host === c.host);
  return [...jar.values()].filter(matches).map((c) => `${c.name}=${c.value}`).join("; ");
}

/** Keep cookie updates from responses, in memory only: the browser owns the
 *  session on disk, and rotating it here would sign the browser out. */
function apiAbsorbCookies(jar: ApiJar, res: Response): void {
  for (const sc of res.headers.getSetCookie()) {
    const [nv, ...attrs] = sc.split(";");
    const eq = nv.indexOf("=");
    if (eq < 1) continue;
    let host = "gemini.google.com";
    for (const a of attrs) {
      const [k, v] = a.trim().split("=");
      if (k.toLowerCase() === "domain" && v) host = v.startsWith(".") ? v : `.${v}`;
    }
    if (host === ".gemini.google.com") host = "gemini.google.com";
    if (host !== ".google.com" && host !== "gemini.google.com") continue;
    const name = nv.slice(0, eq).trim();
    jar.set(`${host}|${name}`, { name, value: nv.slice(eq + 1).trim(), host });
  }
}

async function apiFetch(jar: ApiJar, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { ...API_HEADERS, ...(init.headers as any), Cookie: apiCookieHeader(jar, new URL(url).hostname) },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    throw new ApiFail("net", err?.name === "TimeoutError" ? `no reply within ${timeoutMs / 1000}s` : err?.message ?? String(err));
  }
  apiAbsorbCookies(jar, res);
  if (res.status === 401 || res.status === 403) throw new ApiFail("auth", `HTTP ${res.status} from ${new URL(url).pathname}`);
  if (res.status === 429 || res.status >= 500) throw new ApiFail("net", `HTTP ${res.status} from ${new URL(url).pathname}`);
  return res;
}

/** Load the app page for the per-session tokens the endpoints need. */
async function apiInit(jar: ApiJar): Promise<ApiSession> {
  let url = NEW_CHAT_URL;
  let res: Response;
  for (let hop = 0; ; hop++) {
    res = await apiFetch(jar, url, {}, 30_000);
    const loc = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !loc) break;
    const next = new URL(loc, url);
    if (next.hostname !== "gemini.google.com") throw new ApiFail("auth", `the app redirects to ${next.hostname} (signed out)`);
    if (hop >= 3) throw new ApiFail("format", "the app page redirects in a loop");
    url = next.href;
  }
  if (res.status !== 200) throw new ApiFail("format", `the app page answered HTTP ${res.status}`);
  const html = await res.text();
  const grab = (k: string) => html.match(new RegExp(`"${k}":\\s*"(.*?)"`))?.[1] ?? "";
  const at = grab("SNlM0e");
  const bl = grab("cfb2h");
  const fsid = grab("FdrFJe");
  if (!at) {
    // A signed-out page lacks the token; one that still carries the build
    // label, or links to the sign-in page, is a session problem.
    if (bl || /ServiceLogin|accounts\.google\.com\/(?:v3\/)?signin/i.test(html)) {
      throw new ApiFail("auth", "the app page has no access token (session expired)");
    }
    throw new ApiFail("format", "the app page no longer carries the access token (SNlM0e) or build label (cfb2h)");
  }
  if (!bl) throw new ApiFail("format", "the app page no longer carries the build label (cfb2h)");
  if (!fsid) throw new ApiFail("format", "the app page no longer carries the session id (FdrFJe)");
  return { jar, at, bl, fsid, hl: grab("TuX5cc") || "en", reqid: 10_000 + Math.floor(Math.random() * 90_000) };
}

/* Loading the app page for its tokens costs ~0.5s per call, so they are kept
 * in api-state.json (0600, in the 0700 cache dir) for GEMINI_TOKEN_TTL_MIN
 * minutes (default 60, 0 disables), tied to the signed-in account. A request
 * refused with cached tokens refreshes them and is tried once more. */
const API_TOKEN_TTL_MS = Number(process.env.GEMINI_TOKEN_TTL_MIN ?? 60) * 60_000;

function apiAccount(jar: ApiJar): string {
  const sid = [...jar.values()].find((c) => c.name === "__Secure-1PSID")?.value ?? "";
  return createHash("sha256").update(sid).digest("hex").slice(0, 16);
}

function saveApiTokens(s: ApiSession): void {
  if (API_TOKEN_TTL_MS <= 0) return;
  writeApiState({ tokens: { at: s.at, bl: s.bl, fsid: s.fsid, hl: s.hl, account: apiAccount(s.jar), savedAt: Date.now() } });
}

/** A session from cached tokens when they are fresh, else from the app page. */
async function apiSession(jar: ApiJar): Promise<ApiSession> {
  const t = readApiState().tokens;
  if (t && API_TOKEN_TTL_MS > 0 && t.account === apiAccount(jar) && Date.now() - t.savedAt < API_TOKEN_TTL_MS) {
    return { jar, at: t.at, bl: t.bl, fsid: t.fsid, hl: t.hl, reqid: 10_000 + Math.floor(Math.random() * 90_000), cached: true };
  }
  const s = await apiInit(jar);
  saveApiTokens(s);
  return s;
}

/** Run `fn`; if it fails before Gemini has anything (sentTo unset) while the
 *  tokens are cached, reload them from the app page and run it once more. */
async function apiFreshRetry<T>(s: ApiSession, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: any) {
    if (!s.cached || !(err instanceof ApiFail) || err.sentTo || (err.kind !== "auth" && err.kind !== "format")) throw err;
    writeApiState({ tokens: undefined });
    Object.assign(s, await apiInit(s.jar), { cached: false });
    saveApiTokens(s);
    return fn();
  }
}

/** Replies are ")]}'" then length-prefixed JSON chunks: "<n>\n<json>", with
 *  n counted in UTF-16 units from the newline on (as JS string lengths are). */
class ApiFrames {
  private buf = "";
  private prefixDone = false;
  feed(s: string): any[] {
    this.buf += s;
    if (!this.prefixDone) {
      if (this.buf.length < 4 && ")]}'".startsWith(this.buf)) return [];
      if (this.buf.startsWith(")]}'")) this.buf = this.buf.slice(4);
      this.prefixDone = true;
    }
    const out: any[] = [];
    for (;;) {
      this.buf = this.buf.replace(/^\s+/, "");
      const m = /^(\d+)\n/.exec(this.buf);
      if (!m) break;
      const start = m[1].length;
      const n = Number(m[1]);
      if (this.buf.length - start < n) break;
      const chunk = this.buf.slice(start, start + n);
      this.buf = this.buf.slice(start + n);
      try {
        const p = JSON.parse(chunk);
        if (Array.isArray(p)) out.push(...p);
      } catch {}
    }
    return out;
  }
}

/** Safe nested read: undefined instead of a TypeError on a changed shape. */
const dig = (o: any, ...path: number[]): any => {
  for (const k of path) {
    if (o == null) return undefined;
    o = o[k];
  }
  return o;
};

/** Field n of a JSPB array: at index n, or, for sparse high fields, under
 *  key n+1 of the object in the array's last slot. */
function jspbField(container: any, n: number): any {
  if (!Array.isArray(container) || !container.length) return undefined;
  const v = container[n];
  // An empty slot ([] or null) may mean the value sits in the sparse bundle.
  if (v != null && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Array.isArray(v))) return v;
  const last = container[container.length - 1];
  return last && typeof last === "object" && !Array.isArray(last) ? last[String(n + 1)] : undefined;
}

type ApiImage = { url: string; id: string; alt: string };

/** Images Gemini generated for an answer candidate (rich content field 7). */
function apiImages(candidate: any): ApiImage[] {
  const list = dig(jspbField(dig(candidate, 12), 7), 0);
  if (!Array.isArray(list)) return [];
  return list
    .map((g: any, i: number) => ({
      url: dig(g, 0, 3, 3),
      id: dig(g, 1, 0) ?? `http://googleusercontent.com/image_generation_content/${i}`,
      alt: String(dig(g, 0, 3, 2) ?? ""),
    }))
    .filter((g: any) => typeof g.url === "string" && g.url.startsWith("http"));
}

const nextReqid = (s: ApiSession) => (s.reqid += 100_000);
const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** One batchexecute RPC; returns its decoded payload. */
function apiBatch(s: ApiSession, rpcid: string, payload: unknown): Promise<any> {
  return apiFreshRetry(s, () => apiBatchOnce(s, rpcid, payload));
}

async function apiBatchOnce(s: ApiSession, rpcid: string, payload: unknown): Promise<any> {
  const params = new URLSearchParams({ rpcids: rpcid, "source-path": "/app", hl: s.hl, _reqid: String(nextReqid(s)), rt: "c", bl: s.bl, "f.sid": s.fsid });
  const res = await apiFetch(
    s.jar,
    `${ORIGIN}/_/BardChatUi/data/batchexecute?${params}`,
    {
      method: "POST",
      headers: { "X-Same-Domain": "1", "x-goog-ext-73010989-jspb": "[0]" },
      body: new URLSearchParams({ at: s.at, "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]) }),
    },
    30_000
  );
  if (res.status !== 200) throw new ApiFail("format", `${rpcid} answered HTTP ${res.status}`);
  for (const part of new ApiFrames().feed(await res.text())) {
    if (dig(part, 1) !== rpcid) continue;
    if (typeof dig(part, 2) !== "string") return null; // the RPC ran, with nothing to return
    return JSON.parse(part[2]);
  }
  throw new ApiFail("format", `the ${rpcid} reply has no ${rpcid} frame`);
}

/** Newest turn of a chat (hNvQHb lists turns newest first), or null. */
async function apiNewestTurn(s: ApiSession, cid: string): Promise<any> {
  const data = await apiBatch(s, "hNvQHb", [cid, 1, null, 1, [1], [4], null, 1]);
  return dig(data, 0, 0) ?? null;
}

/** [cid, rid, rcid] of a chat's newest answer: needed to continue it. */
async function apiLatestTurn(s: ApiSession, cid: string): Promise<[string, string, string]> {
  const turn = await apiNewestTurn(s, cid);
  if (!turn) throw new ApiFail("skip", `chat ${cid} was not found`);
  const rid = dig(turn, 0, 1);
  const rcid = dig(turn, 3, 0, 0, 0);
  if (typeof rid !== "string" || typeof rcid !== "string") {
    throw new ApiFail("format", `could not read the latest turn of ${cid} (hNvQHb)`);
  }
  return [cid, rid, rcid];
}

/** Sidebar title of a chat, polling while a new chat's title is generated. */
async function apiChatTitle(s: ApiSession, cid: string, waitMs: number): Promise<string> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    for (const pinned of [1, 0]) {
      const data = await apiBatch(s, "MaZiqc", [13, null, [pinned, null, 1]]);
      const hit = (dig(data, 2) ?? []).find((c: any) => dig(c, 0) === cid);
      if (typeof dig(hit, 1) === "string" && hit[1]) return hit[1];
    }
    if (Date.now() >= deadline) return "";
    await sleep(800);
  }
}

/** Gemini's markdown, minus placeholders for attachments it renders itself. */
function apiCleanText(candidate: any): string {
  let text = String(dig(candidate, 1, 0) ?? "");
  if (/^https?:\/\/googleusercontent\.com\/card_content\/\d+/.test(text)) text = String(dig(candidate, 22, 0) ?? text);
  return text
    .replace(/https?:\/\/googleusercontent\.com\/(?:[\w-]+\/)+[\w-]+\n*/g, "")
    .replace(/\[cite(?:_start|_end|:\s*[\d,\s]+)\]/g, "")
    .trim();
}

/** Markdown to plain text, close to what the browser path prints. */
function markdownToPlain(md: string): string {
  return md
    .replace(/^\s*```[^\n]*\n?/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, "$1 ($2)")
    .replace(/\\([\\`*_{}[\]()#+\-.!>])/g, "$1");
}

/** `final`: an answer not worth retrying (the usage limit). */
type ApiAnswer = { answer: string; cid: string; error: boolean; final?: boolean; images: ApiImage[]; rid: string; rcid: string };

/** Ask one question; `meta` is [cid, rid, rcid] or empty for a new chat. */
async function apiGenerate(
  s: ApiSession,
  question: string,
  meta: string[],
  timeoutMs: number,
  onText: (text: string) => void,
  trace: (msg: string) => void = () => {},
  onThinking: () => void = () => {}
): Promise<ApiAnswer> {
  const t0 = Date.now();
  const uuid = randomUUID().toUpperCase();
  const metadata: any[] = ["", "", "", null, null, null, null, null, null, ""];
  meta.forEach((v, i) => (metadata[i] = v));
  const inner: any[] = new Array(81).fill(null);
  inner[0] = [question, 0, null, null, null, null, 0];
  inner[1] = [s.hl];
  inner[2] = metadata;
  inner[6] = [1];
  inner[7] = 1; // stream
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[0]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4];
  inner[41] = [1];
  inner[53] = 0;
  inner[59] = uuid;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = 1;
  inner[80] = 1;
  // A refused question never reached Gemini, so it may be sent again.
  const res = await apiFreshRetry(s, async () => {
    const params = new URLSearchParams({ hl: s.hl, _reqid: String(nextReqid(s)), rt: "c", bl: s.bl, "f.sid": s.fsid });
    const res = await apiFetch(
      s.jar,
      `${ORIGIN}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?${params}`,
      {
        method: "POST",
        headers: { "X-Same-Domain": "1", "x-goog-ext-525005358-jspb": `["${uuid}",1]` },
        body: new URLSearchParams({ at: s.at, "f.req": JSON.stringify([null, JSON.stringify(inner)]) }),
      },
      timeoutMs
    );
    if (res.status !== 200) throw new ApiFail("format", `the question was refused with HTTP ${res.status}`);
    return res;
  });
  trace(`question accepted (HTTP 200) in ${Date.now() - t0}ms`);

  // From here on Gemini may have the question: every failure says where.
  let cid = meta[0] ?? "";
  const sentTo = () => cid || API_NEW_CHAT;
  try {
    let sent = false; // a reply id arrived
    let rid = "";
    let rcid = "";
    let images: ApiImage[] = [];
    let text = "";
    let done = false;
    let errorCode: number | undefined;
    let frames = 0;
    const parser = new ApiFrames();
    const handle = (parts: any[]) => {
      for (const part of parts) {
        if (!frames) trace(`first frame after ${Date.now() - t0}ms`);
        frames++;
        const code = dig(part, 5, 2, 0, 1, 0);
        if (typeof code === "number") errorCode = code;
        const body = dig(part, 2);
        if (typeof body !== "string") continue;
        let j: any;
        try {
          j = JSON.parse(body);
        } catch {
          continue;
        }
        const m = dig(j, 1);
        if (Array.isArray(m)) {
          if (typeof m[0] === "string" && m[0]) cid = m[0];
          if (typeof m[1] === "string" && m[1]) rid = m[1];
          if (typeof m[1] === "string" && m[1] && !sent) {
            sent = true;
            trace(`reply id after ${Date.now() - t0}ms`);
          }
        }
        const cand = dig(j, 4, 0);
        if (!Array.isArray(cand)) continue;
        if (typeof cand[0] === "string" && cand[0]) rcid = cand[0];
        if (dig(cand, 37, 0, 0)) onThinking();
        const found = apiImages(cand);
        if (found.length) images = found;
        const t = apiCleanText(cand);
        if (dig(cand, 8, 0) === 2 && !done) {
          done = true;
          const thoughts = String(dig(cand, 37, 0, 0) ?? "");
          trace(`answer complete after ${Date.now() - t0}ms${thoughts ? ` (model thought ${thoughts.length} chars first)` : ""}`);
        }
        if (t && t !== text) {
          text = t;
          // Hide a half-sent fence or escape until the next chunk completes it.
          onText(done ? t : t.replace(/\n`{1,3}$/, "").replace(/\\+[`*_~]?$/, ""));
        }
      }
    };
    const decoder = new TextDecoder();
    const body = (res.body as any as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    for (;;) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await body.next();
      } catch (err: any) {
        const why = err?.name === "TimeoutError" ? `no complete answer within ${timeoutMs / 1000}s` : `the answer stream broke: ${err?.message ?? err}`;
        throw new ApiFail("net", why);
      }
      if (next.done) break;
      handle(parser.feed(decoder.decode(next.value, { stream: true })));
    }
    handle(parser.feed(decoder.decode()));

    if (errorCode === 1037) return { answer: "Gemini usage limit reached (error 1037). Try again later.", cid, error: true, final: true, images: [], rid, rcid };
    if (errorCode !== undefined) {
      const known: Record<number, [ApiFailKind, string]> = {
        1013: ["net", "a temporary Gemini error"],
        1060: ["net", "this IP is temporarily blocked"],
        1050: ["format", "the model selection is inconsistent"],
        1052: ["format", "the model header is invalid"],
      };
      // An unlisted code is still a well-formed reply: Gemini failed, the client did not.
      const [kind, what] = known[errorCode] ?? ["net", "an error code this client does not know"];
      throw new ApiFail(kind, `Gemini returned error ${errorCode} (${what})`);
    }
    if (!frames) throw new ApiFail("format", "the answer stream had no readable frames");
    if (!sent || !cid) throw new ApiFail("format", "the answer carried no chat or reply id");
    if (done && !text && !images.length) throw new ApiFail("skip", "the answer has no text or image (a card?)");
    if (!text && !images.length) throw new ApiFail("format", "the answer carried no text at the expected position");
    if (!done) throw new ApiFail("format", "the answer never reported completion");
    return { answer: text, cid, error: !images.length && isErrorAnswer(text), images, rid, rcid };
  } catch (err: any) {
    if (err instanceof ApiFail) throw new ApiFail(err.kind, err.message, sentTo());
    throw new ApiFail("format", `unexpected error while reading the answer: ${err?.message ?? err}`, sentTo());
  }
}

/** The answer to `question` in a chat's newest turn, once complete. Throws
 *  `lost` when the newest turn is another question: Gemini did not keep it. */
async function apiReadAnswer(s: ApiSession, cid: string, question: string, waitMs: number): Promise<string> {
  apiFault("read");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const turn = await apiNewestTurn(s, cid);
    const asked = dig(turn, 2, 0, 0);
    if (typeof asked !== "string") throw new ApiFail("format", `could not read the latest turn of ${cid} (hNvQHb)`);
    if (!sameText(asked, question)) throw new ApiFail("lost", "Gemini did not keep the question");
    const cand = dig(turn, 3, 0, 0);
    if (dig(cand, 8, 0) === 2) {
      const text = apiCleanText(cand);
      if (!text) throw new ApiFail("skip", "the answer has no text (an image or a card?)");
      return text;
    }
    if (Date.now() >= deadline) throw new ApiFail("net", "the answer did not complete in time");
    await sleep(1_500);
  }
}

type ApiTokens = { at: string; bl: string; fsid: string; hl: string; account: string; savedAt: number };
type ApiState = { lastOk?: number; lastFailure?: { at: number; reason: string }; tokens?: ApiTokens };

function readApiState(): ApiState {
  try {
    return JSON.parse(readFileSync(API_STATE, "utf8"));
  } catch {
    return {};
  }
}

function writeApiState(patch: ApiState): void {
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${API_STATE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...readApiState(), ...patch }), { mode: 0o600 });
    renameSync(tmp, API_STATE);
  } catch {}
}

/** The last web API attempt failed on a changed format (and nothing worked since). */
function apiBroken(): ApiState["lastFailure"] | null {
  const st = readApiState();
  return st.lastFailure && st.lastFailure.at > (st.lastOk ?? 0) ? st.lastFailure : null;
}

type Printer = ReturnType<typeof makePrinter>;

/** Gemini may have the question but its answer was lost: read it back,
 *  through the API, else through the browser. Asks again only when Gemini
 *  verifiably did not keep the question. */
async function recoverAnswer(
  opts: Options,
  t0: number,
  s: ApiSession | null,
  sentTo: string,
  printer: Printer,
  view: (md: string) => string
): Promise<number> {
  const known = sentTo !== API_NEW_CHAT;
  const id = known ? sentTo.replace(/^c_/, "") : "";
  if (s && known) {
    try {
      const answer = await apiReadAnswer(s, sentTo, opts.question, Math.min(opts.timeoutMs, API_RECOVER_WAIT_MS));
      note("the question had already reached Gemini; read its answer back instead of asking again");
      printer.finish(view(answer));
      writeChatFile(opts, { id, title: readSessionCache().find((c) => c.id === id)?.title ?? "" });
      const error = isErrorAnswer(answer);
      if (opts.json) console.log(JSON.stringify({ ok: !error, question: opts.question, answer: view(answer), error, url: `${ORIGIN}/app/${id}`, recovered: true }, null, 2));
      return error ? 2 : 0;
    } catch (err: any) {
      if (err instanceof ApiFail && err.kind === "lost") {
        note("Gemini did not keep the question; asking it with the browser");
        printer.endLine();
        return runBrowser(opts, t0);
      }
      log(opts, `reading the answer through the web API failed: ${err?.message ?? err}`);
    }
  }
  note("the question had already reached Gemini; reading its answer with the browser instead of asking again");
  printer.endLine();
  const where = known ? { session: id, last: false } : { session: undefined, last: true };
  return runBrowser({ ...opts, ...where, question: "", fresh: false, transcript: true, answerTo: opts.question }, t0);
}

const IMAGE_DIR = process.env.GEMINI_IMAGE_DIR || join(HOME, "Pictures", "gemini");
/** Longest side of the terminal preview, in pixels (the saved file is full size). */
const PREVIEW_PX = Number(process.env.GEMINI_PREVIEW_PX) || 512;

/** Download a generated image the way Gemini's page does: with `alr=yes`
 *  each hop answers with the next link as text (googleusercontent →
 *  lh3.google.com, which checks the session → a signed googleusercontent
 *  link), until one answers with the image itself. */
async function apiFetchImage(jar: ApiJar, url: string): Promise<Response> {
  for (let hop = 0; hop < 6; hop++) {
    const host = new URL(url).hostname;
    const google = host.endsWith(".google.com");
    const res = await fetch(url, {
      headers: {
        "User-Agent": API_HEADERS["User-Agent"],
        Accept: "*/*",
        Origin: ORIGIN,
        Referer: `${ORIGIN}/`,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": google ? "same-site" : "cross-site",
        ...(google ? { Cookie: apiCookieHeader(jar, host) } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    if ((res.headers.get("content-type") ?? "").startsWith("image/")) return res;
    const loc = res.headers.get("location");
    const next = res.status >= 300 && res.status < 400 && loc ? new URL(loc, url).href : res.ok ? (await res.text()).trim() : "";
    if (!/^https:\/\//.test(next)) throw new Error(`HTTP ${res.status} from ${host}`);
    url = next;
  }
  throw new Error("too many hops");
}

/** Draw an image with kitty's icat. icat normally asks the terminal for its
 *  size and transfer modes, and inside tmux those answers may never arrive,
 *  so there it gets the pane size up front and streams the image inline
 *  (needs tmux `allow-passthrough on`). A time limit keeps a stuck display
 *  from ever holding up the answer. */
function showImage(file: string, opts: Options): void {
  const args = ["kitty", "+icat", "--align", "left"];
  if (process.env.TMUX) {
    const cell = Bun.spawnSync(["tmux", "display", "-p", "#{client_cell_width} #{client_cell_height}"]).stdout.toString().trim().split(" ").map(Number);
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const [cw, ch] = cell.length === 2 && cell.every((n) => n > 0) ? cell : [10, 20];
    args.push("--passthrough=tmux", "--transfer-mode=stream", `--use-window-size=${cols},${rows},${cols * cw},${rows * ch}`);
  }
  args.push("--stdin=no", file);
  // Under rlwrap (the interactive wrapper) our terminal is rlwrap's pty,
  // which garbles the image's escape codes: draw on the real terminal.
  const tty = realTerminal();
  let fd: number | null = null;
  try {
    fd = tty ? openSync(tty, "w") : null;
  } catch {}
  if (fd !== null) Bun.sleepSync(100); // let rlwrap flush the text before it
  const shown = Bun.spawnSync(args, { stdin: "ignore", stdout: fd ?? "inherit", stderr: "pipe", timeout: 8_000 });
  if (fd !== null) closeSync(fd);
  if (shown.exitCode !== 0) log(opts, `kitty +icat did not finish (exit ${shown.exitCode ?? shown.signalCode}): ${shown.stderr.toString().trim()}`);
}

/** The terminal device the user actually looks at, when ours is a relay
 *  (rlwrap's pty): tmux's pane, else the terminal rlwrap writes to. */
function realTerminal(): string | null {
  if (!process.env.RLWRAP_IN_USE) return null;
  if (process.env.TMUX) {
    const pane = Bun.spawnSync(["tmux", "display", "-p", ...(process.env.TMUX_PANE ? ["-t", process.env.TMUX_PANE] : []), "#{pane_tty}"]).stdout.toString().trim();
    if (pane.startsWith("/dev/")) return pane;
  }
  // Walk up to rlwrap and use its stdout.
  for (let pid = process.ppid, i = 0; pid > 1 && i < 10; i++) {
    try {
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "rlwrap") {
        const out = readlinkSync(`/proc/${pid}/fd/1`);
        return out.startsWith("/dev/") ? out : null;
      }
      const st = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      return null;
    }
  }
  return null;
}

/** Save an answer's generated images and show them in kitty (also inside tmux). */
async function apiSaveImages(s: ApiSession, r: ApiAnswer, opts: Options): Promise<string[]> {
  mkdirSync(IMAGE_DIR, { recursive: true });
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const chat = r.cid.replace(/^c_/, "") || "new";
  const saved: string[] = [];
  for (const [i, img] of r.images.entries()) {
    try {
      // =s0-rp: the original size, as lossless PNG.
      const res = await apiFetchImage(s.jar, `${img.url.replace(/=[\w-]+$/, "")}=s0-rp?alr=yes`);
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
      const ext = { "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[type] ?? "png";
      const file = join(IMAGE_DIR, `${chat}-${stamp}-${i + 1}.${ext}`);
      writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
      saved.push(file);
      note(`saved image ${file}`);
    } catch (err: any) {
      warn(`could not download generated image ${i + 1}: ${err?.message ?? err}`);
    }
  }
  if (saved.length && !opts.json && process.stdout.isTTY && (process.env.KITTY_WINDOW_ID || /kitty/.test(process.env.TERM ?? ""))) {
    // Show a small preview, not the saved original: inside tmux the image
    // travels as escape codes, and 1.8 MB of them is slow and fragile.
    const dir = mkdtempSync(join(tmpdir(), "gemini-preview-"));
    try {
      for (const [i, img] of r.images.entries()) {
        try {
          const res = await apiFetchImage(s.jar, `${img.url.replace(/=[\w-]+$/, "")}=s${PREVIEW_PX}?alr=yes`);
          const file = join(dir, `${i + 1}.jpg`);
          writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
          showImage(file, opts);
        } catch (err: any) {
          log(opts, `no preview for image ${i + 1}: ${err?.message ?? err}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return saved;
}

/** A live "waiting… 12s" line on stderr while Gemini is silent (thinking or
 *  drawing an image can take minutes), so a long wait never looks stuck. */
function waitStatus(opts: Options) {
  const on = !!process.stderr.isTTY && !opts.json;
  const t0 = Date.now();
  let label = "waiting for Gemini";
  let shown = false;
  let timer: any = null;
  const draw = () => {
    shown = true;
    process.stderr.write(`\r\x1b[2K${dim(`${label}… ${Math.round((Date.now() - t0) / 1000)}s`)}`);
  };
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (shown) process.stderr.write("\r\x1b[2K");
    shown = false;
  };
  if (on) timer = setInterval(draw, 1000);
  return {
    thinking: () => void (label = "thinking"),
    stop,
  };
}

/** A chat reference the user gave that matches nothing (or too much):
 *  their mistake, not the API's, so it is reported as is. */
class ChatRefError extends Error {}

/** Recent chats, pinned first as in the sidebar; refreshes the title cache. */
async function apiChats(s: ApiSession, count = 50): Promise<{ sessions: Session[]; newest: Session | null }> {
  const rows: { session: Session; ts: number }[] = [];
  let answered = false;
  for (const pinned of [1, 0]) {
    const data = await apiBatch(s, "MaZiqc", [count, null, [pinned, null, 1]]);
    if (data == null) continue;
    answered = true;
    const list = dig(data, 2);
    if (list != null && !Array.isArray(list)) throw new ApiFail("format", "the chat list (MaZiqc) is no longer a list");
    for (const c of list ?? []) {
      const cid = dig(c, 0);
      if (typeof cid !== "string" || !cid) continue;
      const id = cid.replace(/^c_/, "");
      if (rows.some((r) => r.session.id === id)) continue;
      rows.push({ session: { id, title: String(dig(c, 1) ?? ""), url: `${ORIGIN}/app/${id}` }, ts: Number(dig(c, 5, 0) ?? 0) });
    }
  }
  if (!answered) throw new ApiFail("format", "the chat list (MaZiqc) returned no data");
  const sessions = rows.map((r) => r.session);
  writeSessionCache(sessions);
  const newest = rows.reduce<(typeof rows)[number] | null>((a, r) => (!a || r.ts > a.ts ? r : a), null);
  return { sessions, newest: newest?.session ?? null };
}

/** The chat a request names (--session, --last), as an id; "" for a new chat. */
async function apiResolveChat(s: ApiSession, opts: Options): Promise<string> {
  if (opts.last) {
    log(opts, "loading chat list");
    const { newest } = await apiChats(s);
    if (!newest) throw new ChatRefError("No recent chats found");
    log(opts, `using last chat: ${newest.title} (${newest.id})`);
    return newest.id;
  }
  const ref = opts.session;
  if (!ref) return "";
  if (/^https?:\/\//i.test(ref)) {
    const id = ref.match(/\/app\/([0-9a-z]+)/i)?.[1];
    if (!id) throw new ChatRefError(`Not a Gemini chat URL: ${ref}`);
    return id;
  }
  if (/^[0-9a-f]{6,}$/i.test(ref)) {
    if (ref.length >= 16) return ref;
    const { sessions } = await apiChats(s); // a prefix: complete it
    return sessions.find((c) => c.id.toLowerCase().startsWith(ref.toLowerCase()))?.id ?? ref;
  }
  const cached = matchSessionCache(ref);
  if (cached) {
    log(opts, `matched "${cached.title}" (${cached.id})`);
    return cached.id;
  }
  log(opts, "loading chat list");
  const { sessions } = await apiChats(s);
  const needle = ref.toLowerCase();
  const hits = sessions.filter((c) => c.title.toLowerCase().includes(needle));
  if (!hits.length) throw new ChatRefError(`No recent chat matches "${ref}". Try: gemini.ts --search "${ref}"`);
  if (hits.length > 1) {
    process.stderr.write(`${warnLabel("warning")}: ${hits.length} chats match "${ref}":\n`);
    printSessions(hits, { ...opts, json: false });
    throw new ChatRefError("Be more specific, or pass the chat id");
  }
  log(opts, `matched "${hits[0].title}" (${hits[0].id})`);
  return hits[0].id;
}

/** A whole conversation, oldest first. */
async function apiTranscript(s: ApiSession, cid: string, view: (md: string) => string): Promise<Turn[]> {
  const limit = 1000;
  const raw = dig(await apiBatch(s, "hNvQHb", [cid, limit, null, 1, [1], [4], null, 1]), 0);
  if (raw == null) throw new ApiFail("skip", `chat ${cid} was not found`);
  if (!Array.isArray(raw)) throw new ApiFail("format", "the conversation (hNvQHb) is no longer a list of turns");
  const turns: Turn[] = [];
  for (const t of [...raw].reverse()) {
    const asked = dig(t, 2, 0, 0);
    if (typeof asked === "string") turns.push({ role: "user", text: asked });
    const cand = dig(t, 3, 0, 0);
    const answer = Array.isArray(cand) ? apiCleanText(cand) : "";
    const pics = Array.isArray(cand) ? apiImages(cand).length : 0;
    const marker = pics ? `[${pics} generated image${pics > 1 ? "s" : ""}; not downloaded in transcripts]` : "";
    if (answer || marker) turns.push({ role: "model", text: [view(answer), marker].filter(Boolean).join("\n\n") });
  }
  if (raw.length && !turns.length) throw new ApiFail("format", "the conversation's turns carry no text at the expected positions");
  if (raw.length >= limit) warn(`showing only the latest ${limit} turns`);
  return turns;
}

/** --delete: delete each named chat through the web API (the browser path has
 *  no delete), confirming it is gone. Stops at the first failure. */
async function runDelete(opts: Options, t0: number): Promise<number> {
  const s = await apiSession(apiCookies(opts.profile)).catch((err: any) => {
    throw new Error(`could not reach Gemini's web API: ${err?.message ?? err}`);
  });
  log(opts, `web API ready in ${Date.now() - t0}ms`);
  for (const ref of opts.delete) {
    const id = await apiResolveChat(s, { ...opts, session: ref, last: false, fresh: false });
    const cid = `c_${id}`;
    if (!(await apiNewestTurn(s, cid))) throw new Error(`chat ${id} was not found; see --list`);
    const title = readSessionCache().find((c) => c.id === id)?.title ?? "";
    await apiBatch(s, "GzXR5e", [cid]);
    if (await apiNewestTurn(s, cid)) throw new Error(`Gemini accepted the delete of ${id} but the chat is still there`);
    const rest = readSessionCache().filter((c) => c.id !== id);
    if (rest.length) writeSessionCache(rest);
    else rmSync(SESSIONS_CACHE, { force: true });
    console.log(`deleted ${id}${title ? `  ${title}` : ""}`);
  }
  log(opts, `done in ${Date.now() - t0}ms total (web API)`);
  return 0;
}

function provisionalTitle(question: string): string {
  const t = question.replace(/\s+/g, " ").trim();
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

function spawnTitleHelper(opts: Options, id: string): void {
  try {
    const args = [process.execPath, Bun.main, "--title-for", id, "-p", opts.profile];
    if (opts.chatFile) args.push("--chat-file", opts.chatFile);
    Bun.spawn(args, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true } as any).unref();
  } catch {}
}

/** --title-for: poll a new chat's title, cache it, and update --chat-file if it
 *  still points at this chat (the REPL may have moved on). */
async function runTitleHelper(opts: Options): Promise<number> {
  const id = opts.titleFor!;
  const s = await apiSession(apiCookies(opts.profile));
  const title = await apiChatTitle(s, `c_${id}`, 10_000);
  if (!title) return 1;
  upsertSessionCache({ id, title, url: `${ORIGIN}/app/${id}` });
  if (opts.chatFile) {
    try {
      const fields = readFileSync(opts.chatFile, "utf8").replace(/\n$/, "").split("\t");
      if (fields[0] === id) writeChatFile(opts, { id, title, rid: fields[2], rcid: fields[3] });
    } catch {}
  }
  return 0;
}

/** Requests that need the browser itself. */
const apiEligible = (opts: Options) => !(opts.browser || opts.headed || opts.reseed);

/** Serve a request through the web API. Returns null when the browser should
 *  take over. */
async function runViaApi(opts: Options, t0: number): Promise<number | null> {
  if (!apiEligible(opts)) return null;
  const view = (md: string) => (opts.markdown ? md : markdownToPlain(md));
  let printer: Printer | null = null;
  let streamed = false;
  let s: ApiSession | null = null;
  let answered = ""; // chat holding an answered question: never ask it again
  const chatTitle = async (id: string, waitMs = 0) => {
    const cached = readSessionCache().find((c) => c.id === id)?.title ?? "";
    if (cached || !s) return cached;
    const title = await apiChatTitle(s, `c_${id}`, waitMs).catch(() => "");
    if (title) upsertSessionCache({ id, title, url: `${ORIGIN}/app/${id}` });
    return title;
  };
  try {
    apiFault("start");
    s = await apiSession(apiCookies(opts.profile));
    log(opts, `web API ready in ${Date.now() - t0}ms${s.cached ? " (cached tokens)" : ""}`);

    if (opts.list || opts.search) {
      log(opts, "loading chat list");
      let { sessions } = await apiChats(s);
      if (opts.search) {
        const needle = opts.search.toLowerCase();
        sessions = sessions.filter((c) => c.title.toLowerCase().includes(needle));
        if (!sessions.length && !opts.json) warn(`no recent chat matches "${opts.search}"`);
      }
      writeApiState({ lastOk: Date.now() });
      printSessions(sessions, opts);
      log(opts, `done in ${Date.now() - t0}ms total (web API)`);
      return 0;
    }

    const id = await apiResolveChat(s, opts);
    const target = id ? `c_${id}` : "";

    if (opts.transcript) {
      log(opts, "reading transcript");
      const turns = await apiTranscript(s, target, view);
      writeApiState({ lastOk: Date.now() });
      const code = printTranscript(turns, opts, `${ORIGIN}/app/${id}`);
      if (opts.chatFile) writeChatFile(opts, { id, title: await chatTitle(id) });
      log(opts, `transcript: ${turns.length} messages (web API)`);
      return code;
    }

    if (!opts.question) {
      // Session switch with no question: report where it points.
      const url = id ? `${ORIGIN}/app/${id}` : NEW_CHAT_URL;
      if (id) await apiLatestTurn(s, target); // fails (to the browser) for an unknown chat
      if (opts.chatFile && id) writeChatFile(opts, { id, title: await chatTitle(id) });
      if (opts.json) console.log(JSON.stringify({ url }, null, 2));
      else console.log(url);
      return 0;
    }

    printer = makePrinter(opts);
    const [prid, prcid] = (opts.parent ?? "").split(",");
    const meta = !target ? [] : prid && prcid ? [target, prid, prcid] : await apiLatestTurn(s, target);
    if (target) log(opts, `continuing ${target}${prid && prcid ? " (from --parent)" : ""}`);
    const generate = async (m: string[]) => {
      const wait = waitStatus(opts);
      try {
        return await apiGenerate(s!, opts.question, m, opts.timeoutMs, (text) => {
          wait.stop();
          if (!streamed) log(opts, `first text after ${Date.now() - t0}ms`);
          streamed = true;
          printer!.push(view(text));
        }, (msg) => log(opts, msg), wait.thinking);
      } finally {
        wait.stop();
      }
    };
    let r = await generate(meta);
    answered = r.cid || API_NEW_CHAT;
    if (r.error && !r.final && r.cid) {
      // Same as the browser path: one more try in the same chat.
      log(opts, "provider returned an error, retrying once");
      await sleep(500);
      r = await generate(await apiLatestTurn(s, r.cid));
    }
    apiFault("sent", r.cid);
    printer.finish(view(r.answer));
    writeApiState({ lastOk: Date.now() });
    const saved = r.images.length ? await apiSaveImages(s, r, opts) : [];

    const newId = r.cid.replace(/^c_/, "");
    const url = `${ORIGIN}/app/${newId}`;
    if (opts.chatFile && newId) {
      const chat = { id: newId, rid: r.rid, rcid: r.rcid };
      const cached = readSessionCache().find((c) => c.id === newId)?.title;
      if (cached || target) {
        writeChatFile(opts, { ...chat, title: cached || (await chatTitle(newId)) });
      } else {
        // A new chat's title takes a moment to exist: show the question for
        // now and let a detached helper put the real title in place.
        writeChatFile(opts, { ...chat, title: provisionalTitle(opts.question) });
        spawnTitleHelper(opts, newId);
      }
    }
    if (opts.json) {
      const answer = view(r.answer);
      console.log(JSON.stringify({ ok: !r.error, question: opts.question, answer, error: r.error, ms: Date.now() - t0, chars: answer.length, url, images: saved, via: "api" }, null, 2));
    }
    log(opts, `done in ${Date.now() - t0}ms total (web API)`);
    if (r.error) {
      warn("provider returned an error message");
      return 2;
    }
    return 0;
  } catch (err: any) {
    if (err instanceof ChatRefError) throw err;
    // Anything unexpected (a TypeError on a changed shape, say) counts as format.
    const f = err instanceof ApiFail ? err : new ApiFail("format", `unexpected error: ${err?.message ?? err}`);
    const sentTo = f.sentTo || answered;
    printer?.cancel();
    if (f.kind === "auth") {
      log(opts, `web API: ${f.message}; the browser will refresh the session`);
    } else if (f.kind === "skip") {
      log(opts, `web API: ${f.message}; using the browser`);
    } else if (f.kind === "net") {
      warn(`web API request failed (${f.message})${sentTo ? "" : "; using the browser"}`);
    } else {
      writeApiState({ lastFailure: { at: Date.now(), reason: f.message } });
      warn(
        `Gemini's web API no longer matches this client: ${f.message}.\n` +
          `  To fix it, update the "Web API" section of ${Bun.main}\n` +
          `  from ${API_REFERENCE}. Until then, --browser skips the web API.` +
          (sentTo ? "" : `\n  Using the browser for this call (slower, ~500 MB).`)
      );
    }
    if (sentTo) return recoverAnswer(opts, t0, s, sentTo, printer ?? makePrinter(opts), view);
    printer?.endLine();
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Background browser: one headless Chromium shared between invocations
 * over a unix socket, with an idle timeout.
 * ------------------------------------------------------------------ */

type Frame = { t: string; [k: string]: any };

async function openFrames(path: string, onFrame: (f: Frame) => void): Promise<any> {
  let buf = "";
  return Bun.connect({
    unix: path,
    socket: {
      open() {},
      data(_s: any, d: any) {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let f: Frame;
          try {
            f = JSON.parse(line);
          } catch {
            continue;
          }
          onFrame(f);
        }
      },
      close() {
        onFrame({ t: "__closed" });
      },
      error() {
        onFrame({ t: "__closed" });
      },
    },
  });
}

async function canConnect(path: string): Promise<boolean> {
  try {
    const s = await openFrames(path, () => {});
    try {
      s.end();
    } catch {}
    return true;
  } catch {
    return false;
  }
}

async function ensureServer(opts: Options): Promise<void> {
  const path = socketPath(opts.profile);
  if (await canConnect(path)) {
    log(opts, "background browser is already running");
    return;
  }
  log(opts, "starting background browser");

  const args = [
    process.execPath,
    Bun.main,
    "--serve",
    "-p",
    opts.profile,
  ];
  if (opts.serverTimeoutExplicit) args.push("--server-timeout", String(opts.serverTimeoutMs / 1000));
  if (opts.executable) args.push("-e", opts.executable);
  if (opts.verbose) args.push("-v");

  const child = Bun.spawn(args, { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await canConnect(path)) {
      log(opts, "background browser is ready");
      return;
    }
    await sleep(100);
  }
  throw new Error("Background browser did not start; retry with --no-server");
}

async function stopServer(opts: Options): Promise<void> {
  const path = socketPath(opts.profile);
  if (await canConnect(path)) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      openFrames(path, (f) => {
        if (f.t === "bye" || f.t === "__closed") finish();
      })
        .then((s) => {
          try {
            s.write(JSON.stringify({ op: "shutdown" }) + "\n");
          } catch {}
          setTimeout(finish, 5_000);
        })
        .catch(finish);
    });
  }
  // Kill any orphan that still holds the lock (e.g. after a startup race).
  const pid = daemonPidFromLock(path);
  if (pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  releaseDaemonLock(path);
}

/** Returns null when no background browser is available. */
async function runViaServer(opts: Options, t0: number): Promise<number | null> {
  const path = socketPath(opts.profile);
  if (!(await canConnect(path))) return null;
  log(opts, "using background browser");

  const printer = makePrinter(opts);
  let doneFrame: Frame | null = null;
  let resolveResult: (v: any) => void = () => {};
  const result = new Promise<any>((r) => {
    resolveResult = r;
  });

  let sock: any;
  try {
    sock = await openFrames(path, (f) => {
      switch (f.t) {
        case "log":
          if (opts.verbose) errWrite(`${dim("[gemini]")} ${dim(`+${fmtElapsed(Date.now() - t0)}`)} ${f.msg}\n`);
          break;
        case "text":
          printer.push(String(f.v ?? ""));
          break;
        case "sessions":
          resolveResult({ kind: "sessions", sessions: f.sessions ?? [] });
          break;
        case "transcript":
          resolveResult({ kind: "transcript", turns: f.turns ?? [], url: f.url, chat: f.chat });
          break;
        case "done":
          printer.finish(String(f.answer ?? ""));
          doneFrame = f;
          if (!f.chatFollows) resolveResult({ kind: "done", frame: f });
          break;
        case "chat":
          if (doneFrame) resolveResult({ kind: "done", frame: { ...doneFrame, chat: f.chat } });
          break;
        case "fail":
          resolveResult({ kind: "fail", message: f.message });
          break;
        case "__closed":
          resolveResult(doneFrame ? { kind: "done", frame: doneFrame } : { kind: "closed" });
          break;
      }
    });
  } catch {
    return null;
  }

  // Only carry an explicit timeout, so a long one set earlier is not reset.
  const idle = opts.serverTimeoutExplicit ? { idleMs: opts.serverTimeoutMs } : {};
  // Resolve a title from the cached chat list, so the daemon can navigate
  // straight to the chat instead of loading a page just to read the sidebar.
  let sessionRef = opts.session;
  if (opts.session && !directSessionUrl(opts.session)) {
    const hit = matchSessionCache(opts.session);
    if (hit) {
      sessionRef = hit.id;
      log(opts, `matched "${hit.title}" (${hit.id})`);
    }
  }
  const req =
    opts.list || opts.search
      ? { op: opts.search ? "search" : "list", search: opts.search, ...idle }
      : {
          op: "ask",
          question: opts.question,
          session: sessionRef,
          last: opts.last,
          fresh: opts.fresh,
          transcript: opts.transcript,
          settle: opts.answerTo !== undefined,
          markdown: opts.markdown,
          chat: !!opts.chatFile,
          timeoutMs: opts.timeoutMs,
          ...idle,
        };
  try {
    sock.write(JSON.stringify(req) + "\n");
  } catch {
    return null;
  }

  const res = await result;
  try {
    sock.end();
  } catch {}

  if (res.kind === "closed") throw new Error("Background browser closed the connection; retry with --no-server");
  if (res.kind === "fail") throw new Error(res.message);

  if (res.kind === "sessions") {
    if (opts.search && !res.sessions.length && !opts.json) warn(`no recent chat matches "${opts.search}"`);
    printSessions(res.sessions, opts);
    log(opts, `done in ${Date.now() - t0}ms total`);
    return 0;
  }

  if (res.kind === "transcript") {
    const code = printTranscript(res.turns, opts, res.url);
    writeChatFile(opts, res.chat);
    log(opts, `transcript: ${res.turns.length} messages`);
    return code;
  }

  const f = res.frame;
  writeChatFile(opts, f.chat);
  if (!opts.question) {
    if (opts.json) console.log(JSON.stringify({ url: f.url }, null, 2));
    else console.log(f.url);
    return 0;
  }
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: !f.error,
          question: opts.question,
          answer: f.answer,
          error: !!f.error,
          ms: Date.now() - t0,
          chars: String(f.answer ?? "").length,
          url: f.url,
        },
        null,
        2
      )
    );
  }
  if (f.error) {
    warn("provider returned an error message");
    return 2;
  }
  log(opts, `done in ${Date.now() - t0}ms total`);
  return 0;
}

async function serve(opts: Options): Promise<number> {
  const t0 = Date.now();
  const sockPath = socketPath(opts.profile);
  mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });

  // Another daemon already serves this profile, or is starting up.
  if (await canConnect(sockPath)) return 0;
  if (!acquireDaemonLock(sockPath)) return 0;
  try {
    rmSync(sockPath, { force: true });
  } catch {}

  let context: any = null;
  let page: any = null;
  let server: any = null;
  let idleTimer: any = null;
  let idleDeadline = 0;
  let busy = 0;
  let ready: Promise<void> | null = null;
  let signInChecked = false;
  let dirty = false;
  const startupLogs: string[] = [];
  let queue: Promise<void> = Promise.resolve();

  const shutdown = async (code: number) => {
    if (idleTimer) clearTimeout(idleTimer);
    if (purgeTimer) clearTimeout(purgeTimer);
    try {
      server?.stop(true);
    } catch {}
    try {
      await context?.close();
    } catch {}
    try {
      rmSync(sockPath, { force: true });
    } catch {}
    releaseDaemonLock(sockPath);
    process.exit(code);
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleDeadline = 0;
    if (!opts.serverTimeoutMs) return;
    idleDeadline = Date.now() + opts.serverTimeoutMs;
    idleTimer = setTimeout(() => {
      // Never cut a live request; it re-arms when the request finishes.
      if (busy > 0) return;
      void shutdown(0);
    }, opts.serverTimeoutMs);
  };

  /** Launch the browser only. Navigation happens per request, so the app is
   *  never asked to submit while it is still switching between chats. */
  const boot = async () => {
    ensureProfile(opts);
    startupLogs.push("launching chromium");
    const pw = await loadPlaywright(opts);
    context = await launch(pw, { ...opts, logSink: (msg) => void startupLogs.push(msg) });
    page = context.pages()[0] ?? (await context.newPage());
    startupLogs.push(`browser ready in ${Date.now() - t0}ms`);
  };

  const ensureReady = async (send: (f: Frame) => void) => {
    if (!ready) {
      ready = boot();
      ready.catch(() => {
        ready = null;
      });
    }
    await ready;
    for (const msg of startupLogs.splice(0)) send({ t: "log", msg });
  };

  /** Idle, Gemini's page keeps animating: ~40% of a core and memory swinging
   *  by 150 MB. After a reply, collect garbage and pause animations until the
   *  next request. Runs after the reply is sent, never during a request. */
  let cdp: any = null;
  let purgeTimer: any = null;
  let paused = false;
  const pageCdp = async () => (cdp ??= await context.newCDPSession(page));
  const setAnimations = async (on: boolean) => {
    const s = await pageCdp();
    await s.send("Animation.enable");
    await s.send("Animation.setPlaybackRate", { playbackRate: on ? 1 : 0 });
    paused = !on;
  };
  const resumePage = async () => {
    if (purgeTimer) clearTimeout(purgeTimer);
    purgeTimer = null;
    if (paused) await setAnimations(true).catch(() => void (cdp = null));
  };
  const schedulePurge = () => {
    if (purgeTimer) clearTimeout(purgeTimer);
    purgeTimer = setTimeout(() => {
      purgeTimer = null;
      // Through the queue, so it never overlaps a request.
      queue = queue
        .then(async () => {
          if (!page || busy > 0) return;
          const s = await pageCdp();
          await s.send("HeapProfiler.collectGarbage");
          await s.send("Memory.simulatePressureNotification", { level: "critical" });
          await setAnimations(false);
        })
        .catch(() => {
          cdp = null;
        });
    }, 2_000);
  };

  const checkSignedIn = async (ms: number) =>
    page
      .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: ms })
      .then(() => true)
      .catch(() => false);

  const onGemini = () => String(page.url()).startsWith(ORIGIN);

  /** Signed-out cookies can go stale; re-import them from Firefox once. */
  const ensureSignedIn = async (send: (f: Frame) => void, navigate: () => Promise<void>) => {
    if (signInChecked) return;
    signInChecked = true;
    send({ t: "log", msg: "checking sign-in" });
    if (await checkSignedIn(20_000)) return;
    send({ t: "log", msg: "profile is signed out; importing Google cookies from Firefox" });
    await seedCookies(context, opts);
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    await navigate();
    if (!(await checkSignedIn(20_000))) {
      send({ t: "log", msg: "still signed out; run gemini.ts --login" });
    }
  };

  const handle = async (sock: any, req: any) => {
    const send = (f: Frame) => {
      try {
        sock.write(JSON.stringify(f) + "\n");
      } catch {}
    };
    if (req.op === "status") {
      // Answer without booting anything, and without touching the idle clock:
      // a prompt polling status must not keep the browser alive forever.
      const signedIn = page && !req.quick ? await checkSignedIn(1_500) : null;
      send({
        t: "status",
        info: {
          pid: process.pid,
          uptimeMs: Date.now() - t0,
          idleMs: opts.serverTimeoutMs,
          idleLeftMs: busy > 0 ? null : opts.serverTimeoutMs ? Math.max(0, idleDeadline - Date.now()) : -1,
          busy,
          booted: !!page,
          url: page ? page.url() : null,
          signedIn,
        },
      });
      return;
    }

    busy++;
    if (idleTimer) clearTimeout(idleTimer);
    idleDeadline = 0;

    const reqOpts: Options = {
      ...opts,
      markdown: !!req.markdown,
      timeoutMs: Number(req.timeoutMs) || opts.timeoutMs,
      logSink: (msg) => send({ t: "log", msg }),
    };
    log(reqOpts, `request: ${req.op}${req.transcript ? " (transcript)" : ""}`);
    if (Number.isFinite(Number(req.idleMs)) && Number(req.idleMs) > 0) {
      opts.serverTimeoutMs = Number(req.idleMs);
    }

    try {
      await ensureReady(send);
      await resumePage();

      if (req.op === "shutdown") {
        send({ t: "bye" });
        setTimeout(() => void shutdown(0), 30);
        return;
      }

      if (req.op === "list" || req.op === "search") {
        const nav = async () => {
          if (!onGemini()) {
            log(reqOpts, "opening gemini");
            await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
          }
        };
        await nav();
        log(reqOpts, "waiting for composer");
        if (!(await hasComposer(page))) throw await loginError(page);
        await ensureSignedIn(send, nav);
        log(reqOpts, "checking sign-in");
        await requireSignIn(page);
        log(reqOpts, "loading chat list");
        let sessions = await loadSessionsResilient(page, reqOpts);
        if (req.op === "search") {
          const needle = String(req.search ?? "").toLowerCase();
          sessions = sessions.filter((s) => s.title.toLowerCase().includes(needle));
        }
        send({ t: "sessions", sessions });
        return;
      }

      if (req.op !== "ask") {
        send({ t: "fail", message: `unknown op ${req.op}` });
        return;
      }

      const nav = async () => {
        if (dirty) {
          // A previous request failed; start from a clean load.
          dirty = false;
          const target = req.session && directSessionUrl(req.session) ? directSessionUrl(req.session)! : NEW_CHAT_URL;
          log(reqOpts, `resetting after a failed request (${target})`);
          await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 });
        }
        await goToRequestedChat(page, req, reqOpts);
        if (!(await hasComposer(page))) throw await loginError(page);
      };
      await nav();
      if (req.session || req.last) await ensureSignedIn(send, nav);

      if (req.transcript) {
        if (req.settle) await waitForGeneration(page, reqOpts.timeoutMs);
        log(reqOpts, "reading transcript");
        const turns = await readTranscript(page, reqOpts.markdown);
        const chat = req.chat ? await currentChat(page, 300) : null;
        send({ t: "transcript", turns, url: page.url(), chat });
        return;
      }

      if (!req.question) {
        const chat = req.chat ? await currentChat(page, 300) : null;
        send({ t: "done", answer: "", url: page.url(), error: false, ms: Date.now() - t0, chat });
        return;
      }

      const reqStart = Date.now();
      const sink: Sink = {
        push: (text) => send({ t: "text", v: text }),
        finish: () => {},
      };
      const { answer, error, ms } = await askWithRetry(page, req.question, reqOpts, reqStart, sink);
      send({ t: "done", answer, error, url: page.url(), ms, chatFollows: !!req.chat });
      // The answer is on screen already; a new chat's title may take a moment.
      if (req.chat) send({ t: "chat", chat: await currentChat(page, req.session || req.last ? 500 : 3_000) });
    } catch (err: any) {
      dirty = true;
      send({ t: "fail", message: err?.message ?? String(err) });
    } finally {
      busy--;
      if (busy === 0) {
        armIdle();
        if (req.op !== "shutdown") schedulePurge();
      }
    }
  };

  server = Bun.listen({
    unix: sockPath,
    socket: {
      open() {},
      data(sock: any, data: any) {
        sock.__buf = (sock.__buf || "") + data.toString();
        const i = sock.__buf.indexOf("\n");
        if (i < 0) return;
        const line = sock.__buf.slice(0, i);
        sock.__buf = "";
        let req: any;
        try {
          req = JSON.parse(line);
        } catch {
          return;
        }
        // Status never touches the page, so it skips the queue.
        if (req.op === "status") {
          void handle(sock, req).catch(() => {});
          return;
        }
        // One page, so requests must run one at a time.
        queue = queue.then(() => handle(sock, req)).catch(() => {});
      },
      close() {},
      error() {},
    },
  });
  try {
    chmodSync(sockPath, 0o600);
  } catch {}

  const bye = () => void shutdown(0);
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  process.on("SIGHUP", bye);

  armIdle();
  // Keep the process alive until the idle timer or a shutdown request exits.
  return await new Promise<number>(() => {});
}

async function main(): Promise<number> {
  const t0 = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  initColor(opts.color);

  if (opts.serve) return serve(opts);
  if (opts.titleFor) return runTitleHelper(opts);
  if (opts.login) return login(opts);
  if (opts.stopServer) {
    await stopServer(opts);
    log(opts, "background browser stopped");
    return 0;
  }
  if (opts.clearCache) {
    let removed = 0;
    for (const f of [SESSIONS_CACHE, `${SESSIONS_CACHE}.tmp`]) {
      if (existsSync(f)) {
        rmSync(f, { force: true });
        removed++;
      }
    }
    note(removed ? "cleared the cached chat list" : "no cached chat list to clear");
    return 0;
  }
  if (opts.status) {
    await showStatus(opts);
    return 0;
  }

  // A visible window or a reseed needs the profile to itself.
  if (opts.headed || opts.reseed) await stopServer(opts);
  if (opts.reseed) {
    // The next browser start (daemon or direct) imports the cookies again.
    rmSync(join(opts.profile, SEED_MARKER), { force: true });
    if (!opts.question && !opts.list && !opts.search && !opts.transcript && !opts.session && !opts.last) {
      const source = cookieSource();
      note(`Google cookies will be re-imported from ${source} on the next call`);
      return 0;
    }
  }

  if (opts.delete.length) return runDelete(opts, t0);

  const viaApi = await runViaApi(opts, t0);
  if (viaApi !== null) return viaApi;
  return runBrowser(opts, t0);
}

async function runBrowser(opts: Options, t0: number): Promise<number> {
  if (!opts.noServer && !opts.headed) {
    if (opts.serverTimeoutMs > 0) await ensureServer(opts);
    const viaServer = await runViaServer(opts, t0);
    if (viaServer !== null) return viaServer;
  }
  return runDirect(opts, t0);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    leaveAltScreen();
    process.stderr.write(`${errorMessage(err?.message ?? String(err))}\n`);
    process.exit(1);
  });
