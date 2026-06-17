import http from "node:http";
import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.CLI_SUBAGENTS_VIEWER_PORT || process.argv[2] || 49377);
const HOST = "127.0.0.1";
const APP_ID = "cli-subagents-viewer";

function send(res, status, body, type = "application/json") {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "access-control-allow-origin": `http://${HOST}:${PORT}`,
  });
  res.end(payload);
}

function decodePath(value) {
  if (!value) return process.cwd();
  return path.resolve(String(value));
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function listRoots() {
  const roots = [];
  if (process.platform === "win32") {
    for (let code = 65; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (fssync.existsSync(drive)) roots.push(drive);
    }
  } else {
    roots.push("/");
  }
  return roots;
}

function runSync(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    ...options,
  });
}

function fdExecutable() {
  if (process.platform === "win32") {
    const link = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "fd.exe");
    if (fssync.existsSync(link)) return link;
  }
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const result = runSync(cmd, ["fd"], { timeout: 5000 });
  if (result.status !== 0) return null;
  const resolved = result.stdout.trim().split(/\r?\n/).find(Boolean);
  return resolved || null;
}

function fdInstalled() {
  return !!fdExecutable();
}

function spawnAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    proc.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const execFileAsync = promisify(execFile);

const fdState = {
  installing: false,
  scanning: false,
  startedAt: null,
  error: null,
  cache: null,
  installed: null,
};

function refreshFdInstalled() {
  fdState.installed = fdInstalled();
  return fdState.installed;
}

function isFdInstalled() {
  if (fdState.installed === null) return refreshFdInstalled();
  return fdState.installed;
}

function workspaceFromSubagentsDir(subagentsDir) {
  return path.dirname(path.resolve(subagentsDir));
}

async function scanForSubagentDirs() {
  const fd = fdExecutable();
  if (!fd) throw new Error("fd not installed");
  const roots = listRoots();
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await execFileAsync(fd, ["-H", "-t", "d", "^\\.codex-subagents$", ...roots], {
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    }));
  } catch (error) {
    stdout = error.stdout || "";
    stderr = error.stderr || "";
    if (!stdout.trim()) {
      throw new Error(String(stderr).trim() || error.message || "fd scan failed");
    }
  }
  const subagentsDirs = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => path.resolve(line));
  const workspaces = [];
  const seen = new Set();
  for (const subagentsDir of subagentsDirs) {
    const workspace = workspaceFromSubagentsDir(subagentsDir);
    if (seen.has(workspace)) continue;
    seen.add(workspace);
    workspaces.push({
      workspace,
      subagentsDir,
      hasRuns: fssync.existsSync(path.join(subagentsDir, "opencode")) || fssync.existsSync(path.join(subagentsDir, "cursor")),
    });
  }
  workspaces.sort((a, b) => a.workspace.localeCompare(b.workspace));
  return { workspaces, drives: roots };
}

async function installFd() {
  if (process.platform === "win32") {
    const { code, stdout, stderr } = await spawnAsync("winget", [
      "install",
      "--id",
      "sharkdp.fd",
      "--exact",
      "--accept-source-agreements",
      "--accept-package-agreements",
    ], { windowsHide: true });
    const text = (stderr || stdout).trim();
    if (code !== 0 && !/already installed|no available upgrade/i.test(text)) {
      throw new Error(text || `winget exited ${code}`);
    }
    return;
  }
  if (process.platform === "darwin") {
    const { code, stderr } = await spawnAsync("brew", ["install", "fd"]);
    if (code !== 0) throw new Error(stderr.trim() || `brew exited ${code}`);
    return;
  }
  throw new Error("install fd manually, then retry find sessions");
}

function fdStatusPayload() {
  const payload = {
    installed: isFdInstalled(),
    installing: fdState.installing,
    scanning: fdState.scanning,
    error: fdState.error,
    cache: fdState.cache,
  };
  if (fdState.scanning && fdState.startedAt) {
    payload.elapsedMs = Date.now() - fdState.startedAt;
  }
  return payload;
}

async function startFdScan() {
  if (fdState.scanning) return fdStatusPayload();
  if (!isFdInstalled()) {
    fdState.error = "fd not installed";
    return fdStatusPayload();
  }
  fdState.scanning = true;
  fdState.startedAt = Date.now();
  fdState.error = null;
  const startedAt = fdState.startedAt;
  scanForSubagentDirs()
    .then(({ workspaces, drives }) => {
      fdState.cache = {
        workspaces,
        drives,
        scannedAt: new Date().toISOString(),
        elapsedMs: Date.now() - startedAt,
      };
      fdState.error = null;
    })
    .catch((error) => {
      fdState.error = error.message;
    })
    .finally(() => {
      fdState.scanning = false;
      fdState.startedAt = null;
    });
  return fdStatusPayload();
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function pathSegments(resolved) {
  const segments = [];
  if (process.platform === "win32") {
    const parsed = path.parse(resolved);
    if (!parsed.root) return segments;
    let current = parsed.root;
    segments.push({ name: parsed.root.replace(/\\$/, ""), path: current });
    for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      segments.push({ name: part, path: current });
    }
    return segments;
  }

  segments.push({ name: "/", path: "/" });
  let current = path.sep;
  for (const part of resolved.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    segments.push({ name: part, path: current });
  }
  return segments;
}

function parentPath(resolved) {
  const parent = path.dirname(resolved);
  if (process.platform === "win32") {
    const parsed = path.parse(resolved);
    if (path.normalize(resolved) === path.normalize(parsed.root)) return parsed.root;
  }
  if (parent === resolved) return resolved;
  return parent;
}

async function readText(filePath, maxBytes = 512_000) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return { exists: false, text: "", bytes: 0, truncated: false };
    const handle = await fs.open(filePath, "r");
    try {
      const start = Math.max(0, stat.size - maxBytes);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return {
        exists: true,
        text: buffer.toString("utf8"),
        bytes: stat.size,
        truncated: start > 0,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return { exists: false, text: "", bytes: 0, truncated: false };
  }
}

async function readJson(filePath) {
  const raw = await readText(filePath, 2_000_000);
  if (!raw.exists || !raw.text.trim()) return null;
  try {
    return JSON.parse(raw.text);
  } catch {
    return null;
  }
}

async function safeReaddir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function directoryInfo(target) {
  const resolved = decodePath(target);
  const exists = fssync.existsSync(resolved);
  const stat = exists ? await fs.stat(resolved).catch(() => null) : null;
  const readable = !!stat?.isDirectory();
  const entries = readable ? await safeReaddir(resolved) : [];
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(resolved, entry.name);
      return {
        name: entry.name,
        path: fullPath,
        hasRuns: fssync.existsSync(path.join(fullPath, ".codex-subagents")),
      };
    })
    .sort((a, b) => Number(b.hasRuns) - Number(a.hasRuns) || a.name.localeCompare(b.name));

  return {
    path: resolved,
    parent: parentPath(resolved),
    home: os.homedir(),
    roots: listRoots(),
    segments: pathSegments(resolved),
    dirs,
    exists,
    readable,
    hasRuns: readable && fssync.existsSync(path.join(resolved, ".codex-subagents")),
    error: !exists ? "path not found" : !readable ? "not a directory" : "",
  };
}

function statusFromMeta(meta) {
  const exitCode = meta?.exitCode ?? null;
  let running = false;
  const pid = Number(meta?.pid);
  if (Number.isInteger(pid) && pid > 0 && exitCode === null) {
    try {
      process.kill(pid, 0);
      running = true;
    } catch {
      running = false;
    }
  }
  return { running, exitCode };
}

async function readRunFiles(runDir, { peek = false } = {}) {
  const meta = await readJson(path.join(runDir, "meta.json"));
  const config = await readJson(path.join(runDir, "config.json"));
  const exitText = await readText(path.join(runDir, "exit-code.txt"), 128);
  const maxPeek = peek ? 1 : undefined;
  const prompt = await readText(path.join(runDir, "prompt.md"), maxPeek ?? 512_000);
  const stdout = await readText(path.join(runDir, "stdout.log"), maxPeek ?? 512_000);
  const stderr = await readText(path.join(runDir, "stderr.log"), maxPeek ?? 512_000);
  const runner = peek ? { exists: false, text: "", bytes: 0, truncated: false } : await readText(path.join(runDir, "runner.ps1"), 256_000);
  const stat = await fs.stat(runDir).catch(() => null);
  const exitCode = exitText.exists && exitText.text.trim() !== "" ? Number(exitText.text.trim()) : null;
  const status = statusFromMeta({ ...meta, exitCode });
  const id = meta?.runId || path.basename(runDir);
  const cli = meta?.cli?.includes("cursor") ? "cursor" : meta?.cli?.includes("opencode") ? "opencode" : path.basename(path.dirname(runDir));
  return { meta, config, prompt, stdout, stderr, runner, stat, status, exitCode, id, cli };
}

function runListItem(runDir, files, workspaceFallback) {
  const { meta, config, stat, status, id, cli } = files;
  return {
    id,
    cli,
    runDir,
    runUrl: pathToFileURL(runDir).href,
    pid: meta?.pid ?? null,
    childPids: meta?.childPids ?? [],
    model: meta?.model ?? config?.model ?? "",
    title: meta?.title ?? "",
    chatId: meta?.chatId ?? "",
    workspace: meta?.workspace ?? workspaceFallback,
    startedAt: meta?.startedAt ?? "",
    updatedAt: stat?.mtime?.toISOString() ?? "",
    running: status.running,
    exitCode: status.exitCode,
    files: {
      prompt: files.prompt.exists,
      stdout: files.stdout.exists,
      stderr: files.stderr.exists,
      meta: !!meta,
      config: !!config,
    },
  };
}

async function enumerateRuns(target) {
  const workspace = decodePath(target);
  const root = path.join(workspace, ".codex-subagents");
  const result = [];
  for (const cli of ["opencode", "cursor"]) {
    const cliDir = path.join(root, cli);
    const entries = await safeReaddir(cliDir);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runDir = path.join(cliDir, entry.name);
      const files = await readRunFiles(runDir, { peek: true });
      result.push(runListItem(runDir, files, workspace));
    }
  }
  return result.sort((a, b) => String(b.startedAt || b.updatedAt).localeCompare(String(a.startedAt || a.updatedAt)));
}

async function runSummaryByDir(runDirParam) {
  const runDir = decodePath(runDirParam);
  if (!fssync.existsSync(runDir)) return null;
  const files = await readRunFiles(runDir, { peek: true });
  if (!files.meta) return null;
  return runListItem(runDir, files, path.dirname(path.dirname(path.dirname(runDir))));
}

async function runDetailByDir(runDirParam) {
  const runDir = decodePath(runDirParam);
  if (!fssync.existsSync(runDir)) return null;
  const files = await readRunFiles(runDir);
  if (!files.meta) return null;
  return {
    id: files.id,
    cli: files.cli,
    workspace: files.meta.workspace ?? "",
    runDir,
    runUrl: pathToFileURL(runDir).href,
    status: files.status,
    meta: files.meta,
    config: files.config,
    files: {
      prompt: files.prompt,
      stdout: files.stdout,
      stderr: files.stderr,
      exitCode: await readText(path.join(runDir, "exit-code.txt"), 128),
      runner: files.runner,
    },
  };
}

async function runDetail(target, id) {
  const base = path.join(decodePath(target), ".codex-subagents");
  const candidates = [path.join(base, "opencode", id), path.join(base, "cursor", id)];
  const runDir = candidates.find((candidate) => fssync.existsSync(candidate));
  if (!runDir || !isInside(base, runDir)) return null;
  return runDetailByDir(runDir);
}

function page() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>subagents</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Chivo+Mono:ital,wght@0,100..900;1,100..900&family=Karla:ital,wght@0,200..800;1,200..800&display=swap');
:root {
  color-scheme: dark;
  --bg: #08090a;
  --panel: #101214;
  --panel2: #15181b;
  --line: #2a2f35;
  --line2: #3a424b;
  --text: #d8dde1;
  --muted: #7f8992;
  --hot: #d9ff66;
  --blue: #7dc7ff;
  --bad: #ff6b6b;
  --ok: #70e39a;
  --pin: #f0c060;
  --sans: "Karla", system-ui, sans-serif;
  --mono: "Chivo Mono", ui-monospace, monospace;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-weight: 500;
  font-size: 14px;
}
button, input { font: inherit; }
.shell { display: grid; grid-template-rows: auto auto minmax(0, 1fr); height: 100vh; }
.bar {
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
  border-bottom: 1px solid var(--line);
  background: #0b0d0f;
  padding: 6px 8px;
}
.brand { color: var(--hot); font-weight: 700; }
.pathbox {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  min-width: 0;
}
.pathbox input {
  width: 100%;
  border: 1px solid var(--line);
  background: #090b0d;
  color: var(--text);
  padding: 6px 8px;
  outline: none;
  border-right: 0;
}
input:focus { border-color: var(--hot); }
.pathbox:focus-within input,
.pathbox:focus-within button { border-color: var(--hot); }
button {
  height: 32px;
  border: 1px solid var(--line2);
  background: #12161a;
  color: var(--text);
  cursor: pointer;
  padding: 0 10px;
}
button:hover { border-color: var(--hot); color: var(--hot); }
button.ghost { background: transparent; }
button.on { border-color: var(--pin); color: var(--pin); }
button.kill:hover { border-color: var(--bad); color: var(--bad); }
.pane-actions {
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.pane-actions button { width: 100%; }
.nav {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
  padding: 5px 8px;
  min-height: 30px;
}
.chip, .crumb {
  height: 22px;
  border: 1px solid var(--line);
  background: #0d1013;
  color: var(--muted);
  padding: 0 7px;
  cursor: pointer;
}
.chip:hover, .crumb:hover { border-color: var(--hot); color: var(--hot); }
.chip.active { border-color: var(--hot); color: var(--hot); }
.crumbs { display: flex; flex-wrap: wrap; gap: 2px; min-width: 0; }
.sep { color: var(--line2); padding: 0 1px; user-select: none; }
.main {
  display: grid;
  grid-template-columns: 280px minmax(380px, 0.95fr) minmax(520px, 1.3fr);
  min-height: 0;
}
.pane { display: flex; flex-direction: column; min-height: 0; overflow: hidden; border-right: 1px solid var(--line); }
.head {
  height: 30px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  color: var(--muted);
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.count { margin-left: auto; color: var(--hot); }
.scroll { flex: 1; min-height: 0; overflow: auto; }
.section {
  padding: 4px 8px;
  color: var(--muted);
  border-bottom: 1px solid var(--line);
  background: #0d1013;
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.dir, .run {
  width: 100%;
  display: grid;
  gap: 2px;
  text-align: left;
  height: auto;
  min-height: 36px;
  padding: 6px 8px;
  border: 0;
  border-bottom: 1px solid #171b1f;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}
.dir:hover, .run:hover, .run.active { background: #13171a; }
.run:focus-visible { outline: 1px solid var(--hot); outline-offset: -1px; }
.dir.has-runs { border-left: 2px solid var(--hot); padding-left: 6px; }
.dir .name, .run .id { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.tag { color: var(--hot); }
.run { grid-template-columns: minmax(0, 1fr) 54px 44px; column-gap: 6px; align-items: center; }
.run.pinned { border-left: 2px solid var(--pin); padding-left: 6px; }
.pill { justify-self: end; color: #0b0d0f; background: var(--muted); padding: 2px 5px; font-size: 11px; }
.pill.run { background: var(--blue); }
.pill.ok { background: var(--ok); }
.pill.bad { background: var(--bad); }
.pinbtn { justify-self: end; min-width: 36px; height: 22px; padding: 0; font-size: 11px; }
.pinbtn.on { border-color: var(--pin); color: var(--pin); }
.detail { display: grid; grid-template-rows: 30px 30px minmax(0, 1fr); min-height: 0; border-right: 0; }
.detailbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  border-bottom: 1px solid var(--line);
  background: var(--panel2);
  color: var(--muted);
  overflow: hidden;
}
.detailbar .path { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tabs {
  height: 30px;
  display: flex;
  align-items: center;
  gap: 1px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.tabs button {
  height: 29px;
  min-width: 72px;
  border: 0;
  border-right: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
}
.tabs button.active { color: var(--hot); background: #0b0d0f; }
pre {
  margin: 0;
  padding: 10px;
  font-family: var(--mono);
  font-weight: 400;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.4;
  background: #070809;
}
.empty, .err { color: var(--muted); padding: 10px 8px; }
.err { color: var(--bad); }
.banner {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  border-bottom: 1px solid var(--line);
  background: #0d1013;
  padding: 6px 8px;
  color: var(--muted);
}
.banner strong { color: var(--text); }
.banner .actions { display: flex; gap: 6px; margin-left: auto; }
.banner.running strong { color: var(--blue); }
.banner.error { color: var(--bad); }
.banner.hidden { display: none; }
.kv {
  position: sticky;
  top: 0;
  z-index: 1;
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr);
  gap: 5px 8px;
  padding: 10px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.k { color: var(--muted); }
.v { overflow-wrap: anywhere; }
@media (max-width: 1100px) {
  .main { grid-template-columns: 220px minmax(300px, 1fr); }
  .detail { grid-column: 1 / -1; height: 46vh; border-top: 1px solid var(--line); }
}
</style>
</head>
<body>
<div class="shell">
  <div class="bar">
    <div class="brand">subagents</div>
    <div class="pathbox">
      <input id="path" spellcheck="false" title="Windows or POSIX path">
      <button id="pathGo" title="Open path or reload">reload</button>
    </div>
    <button id="kill" class="kill" title="Stop viewer server">kill</button>
  </div>
  <div id="fdBanner" class="banner hidden"></div>
  <div class="nav">
    <div id="roots"></div>
    <span class="sep">|</span>
    <div id="crumbs" class="crumbs"></div>
  </div>
  <div class="main">
    <section class="pane">
      <div class="head"><span>dirs</span><span id="dirCount" class="count"></span></div>
      <div class="pane-actions">
        <button id="find" title="Find .codex-subagents directories on all drives">find</button>
      </div>
      <div id="dirs" class="scroll"></div>
    </section>
    <section class="pane">
      <div class="head"><span>runs</span><span id="runCount" class="count"></span></div>
      <div id="runs" class="scroll"></div>
    </section>
    <section class="detail">
      <div class="detailbar">
        <span id="detailTitle">no run</span>
        <span id="detailPath" class="path"></span>
        <button id="detailPin" class="pinbtn ghost" hidden>pin</button>
      </div>
      <div class="tabs" id="tabs"></div>
      <div id="detail" class="scroll"><div class="empty">no run</div></div>
    </section>
  </div>
</div>
<script>
const PINS_KEY = "cli-subagents.pins.v1";
const FD_CACHE_KEY = "cli-subagents.fd-scan.v1";
const tabs = ["stdout", "stderr", "prompt", "meta", "config", "runner"];
const state = {
  cwd: new URLSearchParams(location.search).get("path") || "",
  parent: "",
  home: "",
  roots: [],
  segments: [],
  dirs: [],
  runs: [],
  pinned: [],
  selectedKey: "",
  detail: null,
  tab: "stdout",
  dirError: "",
  hasRuns: false,
  fd: {
    installed: false,
    installing: false,
    scanning: false,
    error: "",
    cache: null,
    promptDismissed: false,
    promptRequested: false,
  },
  fdPoll: null,
};
const $ = (id) => document.getElementById(id);

function loadPins() {
  try { return JSON.parse(localStorage.getItem(PINS_KEY) || "[]"); }
  catch { return []; }
}
function savePins(pins) { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); }
function isPinned(runDir) { return loadPins().some((pin) => pin.runDir === runDir); }

async function api(path, params = {}, options = {}) {
  const url = new URL(path, location.origin);
  Object.entries(params).forEach(([k, v]) => v !== undefined && v !== "" && url.searchParams.set(k, v));
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function loadFdCache() {
  try { return JSON.parse(localStorage.getItem(FD_CACHE_KEY) || "null"); }
  catch { return null; }
}
function saveFdCache(cache) {
  if (!cache) localStorage.removeItem(FD_CACHE_KEY);
  else localStorage.setItem(FD_CACHE_KEY, JSON.stringify(cache));
}

function applyFdStatus(payload) {
  state.fd.installed = !!payload.installed;
  state.fd.installing = !!payload.installing;
  state.fd.scanning = !!payload.scanning;
  state.fd.error = payload.error || "";
  if (payload.cache) {
    state.fd.cache = payload.cache;
    saveFdCache(payload.cache);
  }
  renderFdBanner();
  renderDirs({ path: state.cwd, parent: state.parent, hasRuns: state.hasRuns, error: state.dirError });
}

async function refreshFdStatus() {
  const payload = await api("/api/fd/status");
  applyFdStatus(payload);
  return payload;
}

function stopFdPoll() {
  if (state.fdPoll) {
    clearInterval(state.fdPoll);
    state.fdPoll = null;
  }
}

function startFdPoll() {
  stopFdPoll();
  state.fdPoll = setInterval(() => {
    refreshFdStatus().then((payload) => {
      if (!payload.scanning && !payload.installing) stopFdPoll();
    }).catch(() => stopFdPoll());
  }, 500);
}

async function startFindSessions() {
  if (state.fd.scanning || state.fd.installing) return;
  const status = await refreshFdStatus();
  if (!status.installed) {
    state.fd.promptRequested = true;
    state.fd.promptDismissed = false;
    renderFdBanner();
    return;
  }
  state.fd.error = "";
  await api("/api/fd/scan", {}, { method: "POST" });
  startFdPoll();
  await refreshFdStatus();
}

async function installFdAndFind() {
  if (state.fd.installing) return;
  state.fd.error = "";
  state.fd.installing = true;
  renderFdBanner();
  try {
    await api("/api/fd/install", {}, { method: "POST" });
    startFdPoll();
    await refreshFdStatus();
    if (state.fd.installed) await startFindSessions();
  } catch (err) {
    state.fd.installing = false;
    state.fd.error = err.message || String(err);
    renderFdBanner();
  }
}

function dismissFdPrompt() {
  state.fd.promptDismissed = true;
  state.fd.promptRequested = false;
  renderFdBanner();
}

function renderFdBanner() {
  const banner = $("fdBanner");
  banner.className = "banner";
  banner.innerHTML = "";
  if (state.fd.installing) {
    banner.classList.add("running");
    banner.innerHTML = "<strong>installing fd</strong><span>via winget — this may take a minute</span>";
    return;
  }
  if (state.fd.scanning) {
    banner.classList.add("running");
    banner.innerHTML = "<strong>scanning drives</strong><span>looking for .codex-subagents directories…</span>";
    return;
  }
  if (state.fd.error) {
    banner.classList.add("error");
    banner.innerHTML =
      '<span class="err">' + escapeHtml(state.fd.error) + "</span>" +
      '<div class="actions"><button type="button" id="fdRetry">retry</button></div>';
    banner.querySelector("#fdRetry")?.addEventListener("click", () => startFindSessions());
    return;
  }
  if (!state.fd.installed && state.fd.promptRequested && !state.fd.promptDismissed) {
    banner.innerHTML =
      "<span>install <strong>fd</strong> to find all session directories?</span>" +
      '<div class="actions"><button type="button" id="fdInstall">install fd</button><button type="button" id="fdDismiss" class="ghost">not now</button></div>';
    banner.querySelector("#fdInstall")?.addEventListener("click", () => installFdAndFind());
    banner.querySelector("#fdDismiss")?.addEventListener("click", () => dismissFdPrompt());
    return;
  }
  banner.classList.add("hidden");
}

function status(run) {
  if (run.running) return ["run", "run"];
  if (run.exitCode === 0) return ["ok", "ok"];
  if (run.exitCode === null || run.exitCode === undefined || Number.isNaN(run.exitCode)) return ["idle", ""];
  return ["x" + run.exitCode, "bad"];
}

function basename(p) {
  const bits = String(p || "").replace(/[\\\\/]+$/, "").split(/[\\\\/]/);
  return bits[bits.length - 1] || p;
}

function pinKey(run) { return run.runDir; }

function togglePin(run) {
  const key = pinKey(run);
  let pins = loadPins();
  if (pins.some((pin) => pin.runDir === key)) {
    pins = pins.filter((pin) => pin.runDir !== key);
  } else {
    pins.unshift({
      runDir: run.runDir,
      workspace: run.workspace,
      id: run.id,
      cli: run.cli,
      model: run.model || "",
    });
  }
  savePins(pins);
  renderRuns();
  renderDetailBar();
}

async function loadPinned() {
  const pins = loadPins();
  if (!pins.length) {
    state.pinned = [];
    return;
  }
  const rows = await Promise.all(pins.map(async (pin) => {
    try {
      const summary = await api("/api/run-summary", { runDir: pin.runDir });
      return { ...pin, ...summary, missing: false };
    } catch {
      return { ...pin, missing: true, running: false, exitCode: null };
    }
  }));
  state.pinned = rows;
}

async function load(target = state.cwd, { keepSelection = true } = {}) {
  const [dir, runs] = await Promise.all([
    api("/api/dir", { path: target }),
    api("/api/runs", { path: target }),
  ]);
  await loadPinned();
  state.cwd = dir.path;
  state.parent = dir.parent;
  state.home = dir.home;
  state.roots = dir.roots;
  state.segments = dir.segments;
  state.dirs = dir.dirs;
  state.runs = runs;
  state.dirError = dir.error || "";
  state.hasRuns = !!dir.hasRuns;
  $("path").value = state.cwd;
  history.replaceState(null, "", "?path=" + encodeURIComponent(state.cwd));
  renderNav(dir);
  renderDirs(dir);
  renderRuns();
  if (!keepSelection || !state.selectedKey) return;
  const here = state.runs.some((run) => pinKey(run) === state.selectedKey);
  const pinned = isPinned(state.selectedKey);
  if (!here && !pinned) clearDetail();
  else refreshDetail().catch(() => {});
}

function renderNav(dir) {
  $("roots").innerHTML = "";
  const home = document.createElement("button");
  home.className = "chip";
  home.textContent = "~";
  home.title = dir.home;
  home.onclick = () => load(dir.home);
  $("roots").appendChild(home);
  for (const root of dir.roots) {
    const chip = document.createElement("button");
    chip.className = "chip" + (dir.path === root || dir.path.startsWith(root) ? " active" : "");
    chip.textContent = root.replace(/\\\\$/, "");
    chip.title = root;
    chip.onclick = () => load(root);
    $("roots").appendChild(chip);
  }
  $("crumbs").innerHTML = "";
  for (let i = 0; i < dir.segments.length; i += 1) {
    const seg = dir.segments[i];
    const btn = document.createElement("button");
    btn.className = "crumb" + (seg.path === dir.path ? " active" : "");
    btn.textContent = seg.name;
    btn.title = seg.path;
    btn.onclick = () => load(seg.path);
    $("crumbs").appendChild(btn);
    if (i < dir.segments.length - 1) {
      const sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = "/";
      $("crumbs").appendChild(sep);
    }
  }
}

function renderDirs(dir) {
  const found = state.fd.cache?.workspaces || [];
  $("dirCount").textContent = String(state.dirs.length + found.length);
  $("dirs").innerHTML = "";
  if (found.length) {
    const head = document.createElement("div");
    head.className = "section";
    const when = state.fd.cache?.scannedAt ? " · " + new Date(state.fd.cache.scannedAt).toLocaleString() : "";
    head.textContent = "found (" + found.length + ")" + when;
    $("dirs").appendChild(head);
    for (const item of found) {
      const el = document.createElement("button");
      el.className = "dir has-runs";
      el.innerHTML =
        '<div class="name">' + escapeHtml(basename(item.workspace)) + ' <span class="tag">sessions</span></div>' +
        '<div class="sub">' + escapeHtml(item.workspace) + "</div>";
      el.onclick = () => load(item.workspace);
      $("dirs").appendChild(el);
    }
    const sep = document.createElement("div");
    sep.className = "section";
    sep.textContent = "browse";
    $("dirs").appendChild(sep);
  }
  if (state.dirError) {
    $("dirs").innerHTML += '<div class="err">' + escapeHtml(state.dirError) + "</div>";
    return;
  }
  const up = document.createElement("button");
  up.className = "dir";
  up.innerHTML = '<div class="name">..</div><div class="sub">' + escapeHtml(dir.parent) + "</div>";
  up.onclick = () => load(dir.parent);
  $("dirs").appendChild(up);
  if (dir.hasRuns) {
    const mark = document.createElement("div");
    mark.className = "section";
    mark.textContent = ".codex-subagents here";
    $("dirs").appendChild(mark);
  }
  for (const item of state.dirs) {
    const el = document.createElement("button");
    el.className = "dir" + (item.hasRuns ? " has-runs" : "");
    el.innerHTML =
      '<div class="name">' + escapeHtml(item.name) + (item.hasRuns ? ' <span class="tag">runs</span>' : "") + '</div>' +
      '<div class="sub">' + escapeHtml(item.path) + "</div>";
    el.onclick = () => load(item.path);
    $("dirs").appendChild(el);
  }
}

function runRow(run, { pinnedSection = false } = {}) {
  const [label, cls] = status(run);
  const key = pinKey(run);
  const el = document.createElement("div");
  el.className = "run" + (key === state.selectedKey ? " active" : "") + (pinnedSection ? " pinned" : "");
  el.tabIndex = 0;
  const ws = basename(run.workspace);
  const sub = pinnedSection
    ? escapeHtml(ws + " / " + run.cli + " / " + (run.model || ""))
    : escapeHtml(run.cli + " / " + (run.model || ""));
  el.innerHTML =
    '<div><div class="id">' + escapeHtml(run.id) + (run.missing ? ' <span class="tag">missing</span>' : "") + '</div><div class="sub">' + sub + "</div></div>" +
    '<div class="pill ' + cls + '">' + escapeHtml(label) + "</div>";
  const pin = document.createElement("button");
  pin.className = "pinbtn ghost" + (isPinned(key) ? " on" : "");
  pin.textContent = isPinned(key) ? "unpin" : "pin";
  pin.onclick = (event) => { event.stopPropagation(); togglePin(run); };
  el.appendChild(pin);
  el.onclick = (event) => { if (event.target.closest(".pinbtn")) return; selectRun(run); };
  el.onkeydown = (event) => { if (event.key === "Enter") selectRun(run); };
  return el;
}

function renderRuns() {
  $("runs").innerHTML = "";
  const pins = state.pinned.filter((run) => isPinned(run.runDir));
  const local = state.runs;
  $("runCount").textContent = String(pins.length + local.length);
  if (!pins.length && !local.length) {
    $("runs").innerHTML = '<div class="empty">empty</div>';
    return;
  }
  if (pins.length) {
    const head = document.createElement("div");
    head.className = "section";
    head.textContent = "pinned (" + pins.length + ")";
    $("runs").appendChild(head);
    for (const run of pins) $("runs").appendChild(runRow(run, { pinnedSection: true }));
  }
  if (local.length) {
    const head = document.createElement("div");
    head.className = "section";
    head.textContent = "here (" + local.length + ")";
    $("runs").appendChild(head);
    for (const run of local) $("runs").appendChild(runRow(run));
  }
}

async function selectRun(run) {
  state.selectedKey = pinKey(run);
  state.detail = await api("/api/run-by-dir", { runDir: run.runDir });
  renderRuns();
  renderTabs();
  renderDetail();
}

async function refreshDetail() {
  if (!state.selectedKey) return;
  state.detail = await api("/api/run-by-dir", { runDir: state.selectedKey });
  renderRuns();
  renderDetailBar();
  renderDetail();
}

function renderDetailBar() {
  const pinBtn = $("detailPin");
  if (!state.detail) {
    $("detailTitle").textContent = "no run";
    $("detailPath").textContent = "";
    pinBtn.hidden = true;
    return;
  }
  $("detailTitle").textContent = state.detail.id;
  $("detailPath").textContent = state.detail.runDir;
  pinBtn.hidden = false;
  pinBtn.textContent = isPinned(state.detail.runDir) ? "unpin" : "pin";
  pinBtn.className = "pinbtn ghost" + (isPinned(state.detail.runDir) ? " on" : "");
  pinBtn.onclick = () => togglePin(state.detail);
}

function renderTabs() {
  $("tabs").innerHTML = "";
  for (const tab of tabs) {
    const el = document.createElement("button");
    el.textContent = tab;
    el.className = tab === state.tab ? "active" : "";
    el.onclick = () => { state.tab = tab; renderTabs(); renderDetail(); };
    $("tabs").appendChild(el);
  }
}

function renderDetail() {
  renderDetailBar();
  if (!state.detail) return clearDetail(false);
  const file = state.detail.files?.[state.tab];
  if (state.tab === "meta" || state.tab === "config") {
    $("detail").innerHTML = "<pre>" + escapeHtml(JSON.stringify(state.detail[state.tab], null, 2) || "") + "</pre>";
    return;
  }
  const bits = [];
  bits.push('<div class="kv">');
  bits.push('<div class="k">run</div><div class="v">' + escapeHtml(state.detail.id) + "</div>");
  bits.push('<div class="k">cli</div><div class="v">' + escapeHtml(state.detail.cli || "") + "</div>");
  bits.push('<div class="k">workspace</div><div class="v">' + escapeHtml(state.detail.workspace || "") + "</div>");
  bits.push('<div class="k">dir</div><div class="v">' + escapeHtml(state.detail.runDir) + "</div>");
  bits.push('<div class="k">state</div><div class="v">' + escapeHtml(state.detail.status.running ? "running" : "done " + state.detail.status.exitCode) + "</div>");
  bits.push("</div>");
  if (!file?.exists) bits.push('<div class="empty">missing</div>');
  else bits.push("<pre>" + escapeHtml((file.truncated ? "[truncated]\\n" : "") + file.text) + "</pre>");
  $("detail").innerHTML = bits.join("");
}

function clearDetail(clearKey = true) {
  if (clearKey) state.selectedKey = "";
  state.detail = null;
  $("tabs").innerHTML = "";
  renderDetailBar();
  $("detail").innerHTML = '<div class="empty">no run</div>';
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function openPath() {
  load($("path").value, { keepSelection: true });
}

$("pathGo").onclick = openPath;
$("find").onclick = () => startFindSessions();
$("path").addEventListener("keydown", (event) => {
  if (event.key === "Enter") openPath();
});
$("kill").onclick = async () => {
  try {
    await api("/api/shutdown", {}, { method: "POST" });
  } catch {}
  document.body.innerHTML = '<div class="empty" style="padding:24px">viewer stopped</div>';
};

const cachedFd = loadFdCache();
if (cachedFd) state.fd.cache = cachedFd;

Promise.all([
  load(state.cwd, { keepSelection: false }),
  refreshFdStatus(),
]).catch((err) => {
  $("detail").innerHTML = "<pre>" + escapeHtml(err.stack || err.message) + "</pre>";
});
setInterval(() => {
  if (!state.cwd) return;
  load(state.cwd, { keepSelection: true }).catch(() => {});
}, 5000);
</script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST") await readBody(req);
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (url.pathname === "/") return send(res, 200, page(), "text/html; charset=utf-8");
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204, { "cache-control": "public, max-age=86400" });
      return res.end();
    }
    if (url.pathname === "/api/health") return send(res, 200, { app: APP_ID, port: PORT, pid: process.pid });
    if (url.pathname === "/api/shutdown" && req.method === "POST") {
      send(res, 200, { ok: true });
      setTimeout(() => {
        server.close(() => process.exit(0));
      }, 50);
      return;
    }
    if (url.pathname === "/api/fd/status") return send(res, 200, fdStatusPayload());
    if (url.pathname === "/api/fd/scan" && req.method === "POST") return send(res, 202, await startFdScan());
    if (url.pathname === "/api/fd/install" && req.method === "POST") {
      if (fdState.installing) return send(res, 409, { error: "install already running" });
      fdState.installing = true;
      fdState.error = null;
      installFd()
        .then(() => {
          refreshFdInstalled();
          fdState.error = isFdInstalled() ? null : "fd installed; restart viewer if find still fails";
        })
        .catch((error) => {
          fdState.error = error.message;
        })
        .finally(() => {
          fdState.installing = false;
        });
      return send(res, 202, fdStatusPayload());
    }
    if (url.pathname === "/api/dir") return send(res, 200, await directoryInfo(url.searchParams.get("path")));
    if (url.pathname === "/api/runs") return send(res, 200, await enumerateRuns(url.searchParams.get("path")));
    if (url.pathname === "/api/run-summary") {
      const summary = await runSummaryByDir(url.searchParams.get("runDir"));
      if (!summary) return send(res, 404, { error: "missing" });
      return send(res, 200, summary);
    }
    if (url.pathname === "/api/run-by-dir") {
      const detail = await runDetailByDir(url.searchParams.get("runDir"));
      if (!detail) return send(res, 404, { error: "missing" });
      return send(res, 200, detail);
    }
    if (url.pathname === "/api/run") {
      const detail = await runDetail(url.searchParams.get("path"), url.searchParams.get("id"));
      if (!detail) return send(res, 404, { error: "missing" });
      return send(res, 200, detail);
    }
    return send(res, 404, { error: "not found" });
  } catch (error) {
    return send(res, 500, { error: error.message, stack: error.stack });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`${APP_ID} http://${HOST}:${PORT}/ pid=${process.pid} home=${os.homedir()}`);
});
