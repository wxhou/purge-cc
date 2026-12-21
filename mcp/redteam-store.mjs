#!/usr/bin/env node
// purge-cc redteam store: MCP server over stdio, SQLite via node:sqlite.
// The tool names and parameter names mirror dsh-purge's redteam_* surface so
// the ported skills keep working unchanged.

import { mkdirSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, lstatSync, realpathSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, relative, dirname, basename, isAbsolute, sep } from "node:path";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch (error) {
  process.stderr.write(
    `purge-cc-redteam: node:sqlite is unavailable (Node ${process.versions.node}). ` +
      "Node 22.13+ or 24+ is required for the redteam store.\n",
  );
  process.exit(1);
}

const HOME = process.env.PURGE_CC_HOME || join(homedir(), ".claude", "purge-cc");
const DB_DIR = join(HOME, "redteam");
const DB_PATH = join(DB_DIR, "redteam.db");
const ROLE_DIR = fileURLToPath(new URL("../roles/", import.meta.url));
const USER_ROLE_DIR = join(DB_DIR, "roles");
const ROLE_ORDER = ["plan", "recon", "assess", "vuln-scan", "exploit", "internal"];
const ROLE_TITLES = {
  plan: "行动计划",
  recon: "信息收集",
  assess: "资产梳理",
  "vuln-scan": "漏洞检测",
  exploit: "漏洞利用",
  internal: "内网渗透",
};

// Filesystem containment, mirroring upstream's lib/path-boundary.js. A tool
// argument must never write outside the engagement's own directory.
function within(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function realDestination(target) {
  let cursor = resolve(target);
  const missing = [];
  for (;;) {
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(basename(cursor));
      cursor = parent;
      continue;
    }
    if (missing.length && !stat.isDirectory() && !stat.isSymbolicLink()) {
      throw Object.assign(new Error(`Not a directory: ${cursor}`), { code: "ENOTDIR" });
    }
    return resolve(realpathSync(cursor), ...missing);
  }
}

function assertWithin(root, target) {
  if (typeof target !== "string" || !target.trim() || target.includes("\0")) {
    throw new Error("Invalid resource path");
  }
  const abs = resolve(target);
  if (!within(root, abs)) throw new Error(`path outside the engagement directory: ${abs}`);
  const real = realDestination(abs);
  if (!within(realDestination(root), real)) {
    throw new Error(`path resolves outside the engagement directory: ${abs}`);
  }
  return abs;
}

function pathComponent(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "." || raw === "..") throw new Error(`invalid path component: ${raw}`);
  if (raw.includes("\0") || raw.includes("/") || raw.includes("\\")) {
    throw new Error(`invalid path component: ${raw}`);
  }
  return raw;
}

// A user-supplied search term must not act as a LIKE wildcard. "%" would match
// every row and "_" any single character; both are escaped and every LIKE in
// this file pairs the pattern with ESCAPE '\\'.
function likePattern(value) {
  return `%${String(value ?? "").replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function resolvePoc(args) {
  if (args.id !== undefined && args.id !== null) {
    const row = db.prepare("SELECT * FROM poc WHERE id = ?").get(Number(args.id));
    if (!row) throw new Error(`poc ${args.id} not found`);
    return row;
  }
  const code = String(args.code ?? "").trim();
  if (!code) throw new Error("poc id or code is required");
  const row = db.prepare("SELECT * FROM poc WHERE title LIKE ? ESCAPE '\\' OR cve LIKE ? ESCAPE '\\'").get(likePattern(code), likePattern(code));
  if (!row) throw new Error(`poc ${code} not found`);
  return row;
}

function engagementDir(engagementId) {
  return join(DB_DIR, "engagements", String(engagementId));
}

mkdirSync(DB_DIR, { recursive: true });

// The store holds credentials in plaintext (upstream's design: the secret is
// meant to be reused by the tunnel tooling). Keep the files readable only by
// the owner, the way the skill's .env is handled.
function restrictPermissions(path) {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* a filesystem without POSIX modes is not ours to fail on */
  }
}

function restrictDirectory(path) {
  try {
    chmodSync(path, 0o700);
  } catch {
    /* ignore */
  }
}

restrictDirectory(DB_DIR);

const db = new DatabaseSync(DB_PATH);
restrictPermissions(DB_PATH);
restrictPermissions(`${DB_PATH}-wal`);
restrictPermissions(`${DB_PATH}-shm`);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS engagement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  scope TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS engagement_archive (
  token TEXT PRIMARY KEY,
  engagement_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  scope TEXT,
  created_at TEXT,
  archived_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS segment (
  cidr TEXT PRIMARY KEY, ip_start TEXT, ip_end TEXT,
  org TEXT, asn TEXT, country TEXT, city TEXT,
  source TEXT, first_seen TEXT, last_seen TEXT
);

CREATE TABLE IF NOT EXISTS asset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  segment_cidr TEXT NOT NULL, ip TEXT NOT NULL,
  ip_int INTEGER,
  state TEXT DEFAULT 'unknown', primary_name TEXT, confidence REAL,
  first_seen TEXT, last_seen TEXT, discovered_at TEXT,
  test_status TEXT DEFAULT 'untested', test_notes TEXT, test_surface TEXT,
  test_updated_at TEXT, test_updated_by TEXT, blocked_count INTEGER DEFAULT 0,
  priority TEXT, potential TEXT, assess_reason TEXT, assessed_at TEXT, assessed_by TEXT,
  UNIQUE(engagement_id, segment_cidr, ip)
);

CREATE TABLE IF NOT EXISTS asset_name (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT,
  provenance TEXT, tool TEXT, first_seen TEXT, last_seen TEXT,
  UNIQUE(asset_id, name, kind)
);

CREATE TABLE IF NOT EXISTS port (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL, proto TEXT DEFAULT 'tcp', port INTEGER NOT NULL,
  state TEXT DEFAULT 'open', provenance TEXT, tool TEXT, banner TEXT,
  url TEXT, title TEXT, first_seen TEXT, last_seen TEXT,
  UNIQUE(asset_id, proto, port)
);

CREATE TABLE IF NOT EXISTS service (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  port_id INTEGER NOT NULL, name TEXT, product TEXT, version TEXT, cpe TEXT,
  provenance TEXT, tool TEXT, first_seen TEXT, last_seen TEXT
);

CREATE TABLE IF NOT EXISTS fingerprint (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL, port_id INTEGER,
  category TEXT, vendor TEXT, product TEXT, version TEXT,
  evidence TEXT, confidence REAL, provenance TEXT, tool TEXT,
  first_seen TEXT, last_seen TEXT
);

CREATE TABLE IF NOT EXISTS edge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  src_kind TEXT NOT NULL, src_id TEXT NOT NULL,
  dst_kind TEXT NOT NULL, dst_id TEXT NOT NULL,
  relation TEXT NOT NULL, confidence REAL,
  first_seen TEXT, last_seen TEXT,
  UNIQUE(engagement_id, src_kind, src_id, dst_kind, dst_id, relation)
);

CREATE TABLE IF NOT EXISTS vuln (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  asset_id INTEGER, port_id INTEGER, cve TEXT, title TEXT, severity TEXT,
  source TEXT, confidence REAL, status TEXT, evidence TEXT, target TEXT,
  found_by_agent TEXT, found_at TEXT, gained TEXT
);

CREATE TABLE IF NOT EXISTS score_point (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  code TEXT, name TEXT NOT NULL, category TEXT,
  points INTEGER DEFAULT 0, description TEXT,
  enabled INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS score_hit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  point_id INTEGER NOT NULL, asset_id INTEGER, vuln_id INTEGER,
  target TEXT, evidence TEXT, note TEXT,
  self_created INTEGER DEFAULT 0, port INTEGER,
  recorded_by TEXT, recorded_at TEXT, points INTEGER
);

CREATE TABLE IF NOT EXISTS credential (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  asset_id INTEGER, host TEXT, username TEXT, secret_type TEXT,
  secret_value TEXT, secret_ref TEXT, privilege TEXT,
  source TEXT, tool TEXT, note TEXT, found_by_agent TEXT, found_at TEXT,
  UNIQUE(engagement_id, host, username, secret_type)
);

CREATE TABLE IF NOT EXISTS access_session (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  asset_id INTEGER, host TEXT, username TEXT, method TEXT, privilege TEXT,
  session_ref TEXT, note TEXT, found_by_agent TEXT, obtained_at TEXT
);

CREATE TABLE IF NOT EXISTS webshell (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  asset_id INTEGER, url TEXT NOT NULL, shell_type TEXT, pass_key TEXT,
  secret_ref TEXT, privilege TEXT,
  status TEXT DEFAULT 'unknown', last_check TEXT, check_note TEXT,
  note TEXT, found_by_agent TEXT, created_at TEXT, updated_at TEXT,
  UNIQUE(engagement_id, url, pass_key)
);

CREATE TABLE IF NOT EXISTS tunnel (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  asset_id INTEGER, webshell_id INTEGER, kind TEXT, listen TEXT,
  entry TEXT, reach TEXT, entry_kind TEXT,
  status TEXT DEFAULT 'unknown', last_check TEXT, check_note TEXT,
  pid TEXT, command TEXT, note TEXT, found_by_agent TEXT,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS http_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  vuln_id INTEGER, asset_id INTEGER, label TEXT,
  method TEXT, url TEXT, status INTEGER,
  request TEXT, response TEXT, note TEXT, captured_by TEXT, captured_at TEXT
);

CREATE TABLE IF NOT EXISTS attack_file (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  target TEXT NOT NULL, name TEXT NOT NULL, kind TEXT,
  path TEXT NOT NULL, description TEXT, evidence TEXT,
  asset_id INTEGER, vuln_id INTEGER, created_by TEXT, created_at TEXT,
  UNIQUE(engagement_id, target, name)
);

CREATE TABLE IF NOT EXISTS attack_step (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  seq INTEGER, stage TEXT, title TEXT, detail TEXT,
  asset_id INTEGER, vuln_id INTEGER, access_id INTEGER,
  evidence_ref TEXT, tool TEXT, result TEXT, recorded_by TEXT, recorded_at TEXT
);

CREATE TABLE IF NOT EXISTS poc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, kind TEXT, category TEXT, cve TEXT, component TEXT,
  versions TEXT, severity TEXT, language TEXT, source TEXT, source_url TEXT,
  description TEXT, usage TEXT, content TEXT, path TEXT, filename TEXT,
  verified INTEGER DEFAULT 0, verified_note TEXT, tags TEXT,
  created_by TEXT, created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_slot (
  engagement_id INTEGER NOT NULL,
  slot INTEGER NOT NULL, label TEXT, key TEXT, opened_at TEXT,
  PRIMARY KEY (engagement_id, slot)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY, value TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS shot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL, path TEXT, data_base64 TEXT, label TEXT,
  kind TEXT, point_code TEXT, hit_id INTEGER, asset_id INTEGER, target TEXT,
  note TEXT, source_ref TEXT, captured_at TEXT, created_at TEXT
);

CREATE TABLE IF NOT EXISTS evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL, operation TEXT, parameters TEXT, result TEXT,
  confidence TEXT, authority TEXT, limitations TEXT, supporting_ev_ids TEXT,
  source_agent TEXT, raw_ref TEXT, status TEXT DEFAULT 'claimed',
  claimed_ev_id INTEGER, verified_result TEXT, verified_by TEXT,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS unknown (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL, question TEXT, severity TEXT, domain TEXT,
  recommended_probe TEXT, supporting_ev_ids TEXT, disposition TEXT,
  resolution TEXT, status TEXT DEFAULT 'open', created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS poc_use (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  poc_id INTEGER, engagement_id INTEGER, code TEXT, used_on TEXT,
  used_by TEXT, note TEXT, used_at TEXT
);
`);

const now = () => new Date().toISOString();

// The binding is per server process, not global: several Claude Code sessions
// share this database file, and upstream refuses to let one session write into
// a target another session already owns.
const SESSION_BINDING = { engagementId: null };

function boundEngagementId() {
  return SESSION_BINDING.engagementId;
}

const engId = (args) => {
  const raw = args.engagement;
  if (raw === undefined || raw === null || String(raw).trim() === "") return boundEngagementId();
  const text = String(raw).trim();
  const numeric = Number(text);
  if (Number.isInteger(numeric)) {
    // An id that names no target must fail loudly: accepting it writes rows
    // that no target-scoped view can read back.
    const row = db.prepare("SELECT id FROM engagement WHERE id = ?").get(numeric);
    if (!row) {
      const archived = db.prepare("SELECT name FROM engagement_archive WHERE engagement_id = ?").get(numeric);
      if (archived) {
        throw new Error(`target "${archived.name}" is archived; restore it with redteam_engagement_restore first`);
      }
      throw new Error(`engagement ${numeric} not found; open it first with redteam_engagement_open`);
    }
    return Number(row.id);
  }
  const row = db.prepare("SELECT id FROM engagement WHERE name = ?").get(text);
  if (row) return Number(row.id);
  // A name shared by several targets is ambiguous and must not resolve to an
  // arbitrary one; a unique substring match is allowed.
  const similar = db
    .prepare("SELECT id, name FROM engagement WHERE name LIKE ? ESCAPE '\\' ORDER BY name")
    .all(likePattern(text));
  if (similar.length === 1) return Number(similar[0].id);
  if (similar.length > 1) {
    throw new Error(`engagement "${text}" is ambiguous; candidates: ${similar.map((r) => r.name).join(", ")}`);
  }
  const archived = archivedEngagement(text);
  if (archived) {
    throw new Error(`target "${archived.name}" is archived; restore it with redteam_engagement_restore first`);
  }
  return null;
};

function requireEngagement(args) {
  const id = engId(args);
  if (id === null) {
    throw new Error(
      "no engagement bound to this session; pass an engagement id or name, " +
        "or bind one with redteam_engagement_open (new or existing) / redteam_session_bind",
    );
  }
  return id;
}

// An archived target keeps its rows but leaves the active table, so a name can
// be reused and an archived id can never be written to by accident.
function archivedEngagement(idOrName) {
  const text = String(idOrName ?? "").trim();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isInteger(numeric)) {
    return db.prepare("SELECT * FROM engagement_archive WHERE engagement_id = ?").get(numeric) ?? null;
  }
  return db.prepare("SELECT * FROM engagement_archive WHERE name = ?").get(text) ?? null;
}

function resolveActiveEngagement(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("engagement is required: pass an engagement id or a target name");
  const numeric = Number(text);
  let row = null;
  if (Number.isInteger(numeric)) row = db.prepare("SELECT * FROM engagement WHERE id = ?").get(numeric);
  if (!row) row = db.prepare("SELECT * FROM engagement WHERE name = ?").get(text);
  if (!row) {
    const archived = archivedEngagement(text);
    if (archived) {
      throw new Error(`target "${archived.name}" is archived; restore it with redteam_engagement_restore first`);
    }
    throw new Error(`engagement "${text}" not found; open it first with redteam_engagement_open`);
  }
  return row;
}

// Everything a target owns, in the order a hard delete must empty it: the
// engagement-scoped rows first, then the rows hanging off its assets.
const ENGAGEMENT_SCOPED_TABLES = [
  "shot",
  "evidence",
  "unknown",
  "poc_use",
  "score_hit",
  "score_point",
  "attack_step",
  "attack_file",
  "http_evidence",
  "tunnel",
  "webshell",
  "access_session",
  "credential",
  "vuln",
  "edge",
  "agent_slot",
];

function deleteEngagementData(id) {
  for (const table of ENGAGEMENT_SCOPED_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE engagement_id = ?`).run(id);
  }
  const assetIds = db.prepare("SELECT id FROM asset WHERE engagement_id = ?").all(id).map((r) => Number(r.id));
  if (assetIds.length) {
    const marks = assetIds.map(() => "?").join(",");
    const portIds = db.prepare(`SELECT id FROM port WHERE asset_id IN (${marks})`).all(...assetIds).map((r) => Number(r.id));
    if (portIds.length) {
      const portMarks = portIds.map(() => "?").join(",");
      db.prepare(`DELETE FROM service WHERE port_id IN (${portMarks})`).run(...portIds);
    }
    db.prepare(`DELETE FROM fingerprint WHERE asset_id IN (${marks})`).run(...assetIds);
    db.prepare(`DELETE FROM port WHERE asset_id IN (${marks})`).run(...assetIds);
    db.prepare(`DELETE FROM asset_name WHERE asset_id IN (${marks})`).run(...assetIds);
  }
  db.prepare("DELETE FROM asset WHERE engagement_id = ?").run(id);
}

function json(value) {
  return JSON.stringify(value, null, 2);
}

function segmentOf(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return String(ip);
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return String(ip);
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

function ipInt(ip) {
  const parts = String(ip).split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function parseHostPort(listen) {
  if (!listen) return null;
  const raw = String(listen).trim();
  const withScheme = raw.includes("://") ? raw : `tcp://${raw}`;
  try {
    const url = new URL(withScheme);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (!url.hostname || !Number.isInteger(port)) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

function probeTcp(listen, timeoutMs) {
  const target = parseHostPort(listen);
  if (!target) return Promise.resolve({ alive: false, note: `无法解析 listen: ${listen}` });
  return new Promise((resolve) => {
    const socket = connect({ host: target.host, port: target.port });
    const done = (alive, note) => {
      socket.destroy();
      resolve({ alive, note });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true, `tcp ${target.host}:${target.port} 可连接`));
    socket.once("timeout", () => done(false, `tcp ${target.host}:${target.port} 超时`));
    socket.once("error", (error) => done(false, `tcp ${target.host}:${target.port} 失败: ${error.message}`));
  });
}

async function probeHttp(url, timeoutMs) {
  if (!url) return { alive: false, note: "没有 URL" };
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Upstream counts anything below 500 as online; a 5xx means the endpoint
    // is up but broken, which is not a live shell.
    const alive = response.status < 500;
    return { alive, note: `HTTP ${response.status}` };
  } catch (error) {
    return { alive: false, note: `请求失败: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const STATUS_TABLES = [
  ["engagements", "engagement"],
  ["assets", "asset"],
  ["vulns", "vuln"],
  ["credentials", "credential"],
  ["webshells", "webshell"],
  ["tunnels", "tunnel"],
  ["pocs", "poc"],
  ["attack_steps", "attack_step"],
];

function buildGraph(engagementId, cidr) {
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const pushNode = (node) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  };
  const pushEdge = (from, to, relation) => {
    edges.push({ from, to, relation });
  };

  const assets = cidr
    ? db.prepare("SELECT * FROM asset WHERE engagement_id = ? AND segment_cidr = ?").all(engagementId, cidr)
    : db.prepare("SELECT * FROM asset WHERE engagement_id = ?").all(engagementId);
  for (const asset of assets) {
    pushNode({ id: `seg:${asset.segment_cidr}`, kind: "segment", label: asset.segment_cidr });
    pushNode({ id: `asset:${asset.id}`, kind: "asset", label: asset.ip, state: asset.state, priority: asset.priority });
    pushEdge(`seg:${asset.segment_cidr}`, `asset:${asset.id}`, "contains");
    for (const port of db.prepare("SELECT * FROM port WHERE asset_id = ?").all(asset.id)) {
      pushNode({ id: `port:${port.id}`, kind: "port", label: `${asset.ip}:${port.port}`, state: port.state });
      pushEdge(`asset:${asset.id}`, `port:${port.id}`, "exposes");
    }
    for (const name of db.prepare("SELECT * FROM asset_name WHERE asset_id = ?").all(asset.id)) {
      pushNode({ id: `domain:${name.name}`, kind: "domain", label: name.name });
      pushEdge(`domain:${name.name}`, `asset:${asset.id}`, "resolves");
    }
  }
  for (const shell of db.prepare("SELECT * FROM webshell WHERE engagement_id = ?").all(engagementId)) {
    pushNode({ id: `webshell:${shell.id}`, kind: "webshell", label: shell.url, status: shell.status });
    if (shell.asset_id) pushEdge(`webshell:${shell.id}`, `asset:${shell.asset_id}`, "entry");
  }
  for (const tunnel of db.prepare("SELECT * FROM tunnel WHERE engagement_id = ?").all(engagementId)) {
    pushNode({ id: `tunnel:${tunnel.id}`, kind: "tunnel", label: tunnel.listen ?? tunnel.kind, status: tunnel.status });
    if (tunnel.webshell_id) pushEdge(`tunnel:${tunnel.id}`, `webshell:${tunnel.webshell_id}`, "via");
    if (tunnel.asset_id) pushEdge(`tunnel:${tunnel.id}`, `asset:${tunnel.asset_id}`, "reaches");
  }
  for (const cred of db.prepare("SELECT * FROM credential WHERE engagement_id = ?").all(engagementId)) {
    pushNode({ id: `credential:${cred.id}`, kind: "credential", label: `${cred.host} ${cred.username}`, privilege: cred.privilege });
    if (cred.asset_id) pushEdge(`asset:${cred.asset_id}`, `credential:${cred.id}`, "yields");
  }
  for (const edge of db.prepare("SELECT * FROM edge WHERE engagement_id = ?").all(engagementId)) {
    pushEdge(`${edge.src_kind}:${edge.src_id}`, `${edge.dst_kind}:${edge.dst_id}`, edge.relation);
  }
  return { nodes, edges };
}

function bfs(startId, adjacency, goals) {
  const queue = [[startId]];
  const visited = new Set([startId]);
  while (queue.length) {
    const path = queue.shift();
    const tail = path[path.length - 1];
    for (const next of adjacency.get(tail) ?? []) {
      if (visited.has(next.to)) continue;
      visited.add(next.to);
      const extended = [...path, { id: next.to, relation: next.relation }];
      if (goals.has(next.to)) return extended;
      queue.push(extended);
    }
  }
  return null;
}

function writeStatus() {
  try {
    const counts = {};
    for (const [label, table] of STATUS_TABLES) {
      counts[label] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    }
    const engagements = db.prepare("SELECT id, name, created_at FROM engagement ORDER BY id").all();
    const statusPath = join(DB_DIR, "status.json");
    writeFileSync(
      statusPath,
      `${JSON.stringify({ updated_at: now(), counts, engagements }, null, 2)}\n`,
      "utf8",
    );
    restrictPermissions(statusPath);
  } catch {
    /* a status snapshot is a convenience; never let it break a tool call */
  }
}

const TOOLS = [
  {
    name: "redteam_engagement_open",
    description: "打开或创建一次攻防演练靶标（按单位名称）。后续资产工具都作用于它。",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "靶标单位名称" },
        scope: { type: "array", items: { type: "string" }, description: "授权范围 CIDR 列表" },
      },
      required: ["target"],
    },
  },
  {
    name: "redteam_engagement_list",
    description: "列出所有靶标：活跃靶标与已归档靶标。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "redteam_engagement_archive",
    description: "归档一个靶标：移出活跃列表，数据保留，名字可以复用。会话仍绑定在该靶标时拒绝归档。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string", description: "靶标 id 或单位名称" },
        created_at: { type: "string", description: "归档前看到的创建时间，用于确认靶标未被改动" },
      },
      required: ["engagement"],
    },
  },
  {
    name: "redteam_engagement_restore",
    description: "恢复一个已归档靶标。同名活跃靶标存在时拒绝，不会覆盖已有数据。",
    inputSchema: {
      type: "object",
      properties: { token: { type: "string", description: "归档列表里的 token" } },
      required: ["token"],
    },
  },
  {
    name: "redteam_engagement_delete",
    description: "彻底删除一个已归档靶标及其全部数据，不可恢复，必须输入完整名称确认。",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "归档列表里的 token" },
        confirm_name: { type: "string", description: "确认名称，必须与靶标全名一致" },
      },
      required: ["token", "confirm_name"],
    },
  },
  {
    name: "redteam_session_info",
    description: "查看当前绑定的是哪个靶标，以及它的资产统计。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "redteam_sessions",
    description: "WebShell / 隧道 / 凭据 / 访问会话的一屏总览。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_preflight",
    description: "开工前自检：本机工具、必需环境变量、外网基础设施是否就绪。",
    inputSchema: { type: "object", properties: { include: { type: "string" } } },
  },
  {
    name: "redteam_agent_slot",
    description: "占用/释放执行位。同一靶标最多 3 个并发执行智能体。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "open | close | list" },
        label: { type: "string" },
        key: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "redteam_asset_add",
    description: "登记一条资产（IP + 网段）。发现即落库。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        ip: { type: "string" },
        state: { type: "string" },
        primary_name: { type: "string" },
        provenance: { type: "string", description: "passive | active" },
        tool: { type: "string" },
        discovered_at: { type: "string" },
        first_seen: { type: "string" },
        names: { type: "array", items: { type: "string" } },
        ports: { type: "array", items: { type: "object" } },
      },
      required: ["ip"],
    },
  },
  {
    name: "redteam_asset_upsert",
    description: "按 IP 登记或更新资产。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        ip: { type: "string" },
        state: { type: "string" },
        primary_name: { type: "string" },
        provenance: { type: "string" },
        tool: { type: "string" },
        names: { type: "array", items: { type: "string" } },
        ports: { type: "array", items: { type: "object" } },
      },
      required: ["ip"],
    },
  },
  {
    name: "redteam_asset_query",
    description: "查询资产列表，可按网段、端口、服务、指纹、来源、状态与关键词过滤。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        cidr: { type: "string" },
        port: { type: "number" },
        service: { type: "string" },
        fingerprint: { type: "string" },
        provenance: { type: "string" },
        q: { type: "string" },
        state: { type: "string" },
        scope: { type: "string" },
        sort: { type: "string", description: "todo | priority | ip | seen" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "redteam_asset_get",
    description: "取一条资产的详情：端口、服务、指纹、测试状态与评估。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" }, id: { type: "number" } }, required: ["id"] },
  },
  {
    name: "redteam_asset_stats",
    description: "靶标资产统计：总数、按状态/优先级分布、已评估与未评估数。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_asset_assess",
    description: "写一条资产的评估结论：优先级、预期成果、依据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        asset_id: { type: "number" },
        ip: { type: "string" },
        priority: { type: "string", description: "high | medium | low" },
        potential: { type: "string" },
        reason: { type: "string" },
        assessed_by: { type: "string" },
      },
    },
  },
  {
    name: "redteam_asset_test",
    description: "回写一条资产的测试状态与结论，避免重复劳动。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        asset_id: { type: "number" },
        ip: { type: "string" },
        status: { type: "string", description: "untested | tested | blocked" },
        test: { type: "string" },
        notes: { type: "string" },
        surface: { type: "string" },
        blocked: { type: "boolean" },
        updated_by: { type: "string" },
      },
    },
  },
  {
    name: "redteam_asset_link",
    description: "在两条资产之间建立关系边。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        src_kind: { type: "string" },
        src_id: { type: "string" },
        dst_kind: { type: "string" },
        dst_id: { type: "string" },
        relation: { type: "string" },
        confidence: { type: "number" },
      },
      required: ["src_kind", "src_id", "dst_kind", "dst_id", "relation"],
    },
  },
  {
    name: "redteam_vuln_add",
    description: "登记一条漏洞。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        asset_id: { type: "number" },
        cve: { type: "string" },
        title: { type: "string" },
        severity: { type: "string" },
        status: { type: "string", description: "suspected | confirmed | exploited | abandoned" },
        target: { type: "string" },
        source: { type: "string" },
        confidence: { type: "number" },
        evidence: { type: "string" },
        found_by_agent: { type: "string" },
        gained: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "redteam_vuln_query",
    description: "查询漏洞列表，可按严重度、状态、CVE、资产与网段过滤。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        severity: { type: "string" },
        status: { type: "string" },
        cve: { type: "string" },
        asset_id: { type: "number" },
        cidr: { type: "string" },
        q: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "redteam_vuln_update",
    description: "更新一条漏洞的状态、严重度或证据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        id: { type: "number" },
        status: { type: "string" },
        severity: { type: "string" },
        evidence: { type: "string" },
        confidence: { type: "number" },
        gained: { type: "string" },
        title: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "redteam_credential_add",
    description: "登记一条凭据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        host: { type: "string" },
        username: { type: "string" },
        secret_type: { type: "string" },
        secret_value: { type: "string" },
        secret_ref: { type: "string" },
        privilege: { type: "string" },
        asset_id: { type: "number" },
        source: { type: "string" },
        tool: { type: "string" },
        note: { type: "string" },
        found_by_agent: { type: "string" },
      },
      required: ["host", "username"],
    },
  },
  {
    name: "redteam_credential_list",
    description: "列出凭据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        host: { type: "string" },
        username: { type: "string" },
        withValue: { type: "boolean", description: "true 返回明文口令；默认只标记已存储" },
      },
    },
  },
  {
    name: "redteam_access_add",
    description: "登记一次访问会话（拿到入口后的可控访问记录）。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        host: { type: "string" },
        username: { type: "string" },
        method: { type: "string" },
        privilege: { type: "string" },
        asset_id: { type: "number" },
        session_ref: { type: "string" },
        note: { type: "string" },
        found_by_agent: { type: "string" },
      },
      required: ["host"],
    },
  },
  {
    name: "redteam_access_list",
    description: "列出访问会话。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" }, host: { type: "string" } } },
  },
  {
    name: "redteam_webshell_add",
    description: "登记一个已上线的 WebShell 入口。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        url: { type: "string" },
        shell_type: { type: "string" },
        pass_key: { type: "string" },
        privilege: { type: "string" },
        secret_ref: { type: "string" },
        asset_id: { type: "number" },
        note: { type: "string" },
        found_by_agent: { type: "string" },
      },
      required: ["url"],
    },
  },
  {
    name: "redteam_webshell_list",
    description: "列出 WebShell。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, status: { type: "string" }, asset_id: { type: "number" } },
    },
  },
  {
    name: "redteam_webshell_update",
    description: "更新 WebShell 状态或备注。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        id: { type: "number" },
        status: { type: "string" },
        privilege: { type: "string" },
        note: { type: "string" },
        check_note: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "redteam_tunnel_add",
    description: "登记一条内网隧道（suo5 / frp / chisel / ssh -R / socks5）。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        kind: { type: "string" },
        listen: { type: "string" },
        entry: { type: "string" },
        reach: { type: "string" },
        entry_kind: { type: "string" },
        webshell_id: { type: "number" },
        asset_id: { type: "number" },
        command: { type: "string" },
        pid: { type: "string" },
        note: { type: "string" },
        found_by_agent: { type: "string" },
      },
      required: ["kind"],
    },
  },
  {
    name: "redteam_tunnel_list",
    description: "列出隧道。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" }, status: { type: "string" } } },
  },
  {
    name: "redteam_tunnel_update",
    description: "更新隧道状态、监听地址或可达网段。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        id: { type: "number" },
        status: { type: "string" },
        listen: { type: "string" },
        reach: { type: "string" },
        entry: { type: "string" },
        entry_kind: { type: "string" },
        note: { type: "string" },
        check_note: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "redteam_session_check",
    description: "复查 WebShell 与隧道的存活状态，回写结果。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        timeoutMs: { type: "number" },
        probe: { type: "boolean", description: "true（默认）实际探测并回写状态；false 只读回上次记录" },
      },
    },
  },
  {
    name: "redteam_score_hit",
    description: "记录一次得分点命中。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        code: { type: "string" },
        point_id: { type: "number" },
        point_name: { type: "string" },
        points: { type: "number" },
        target: { type: "string" },
        asset_id: { type: "number" },
        port: { type: "number" },
        vuln_id: { type: "number" },
        step_id: { type: "number" },
        evidence: { type: "string" },
        self_created: { type: "boolean" },
        note: { type: "string" },
        recorded_by: { type: "string" },
      },
      required: ["point_name"],
    },
  },
  {
    name: "redteam_score_list",
    description: "列出得分点与命中记录。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "redteam_chain_add",
    description: "记录攻击链上的一个步骤。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        stage: { type: "string" },
        title: { type: "string" },
        detail: { type: "string" },
        tool: { type: "string" },
        result: { type: "string" },
        asset_id: { type: "number" },
        vuln_id: { type: "number" },
        access_id: { type: "number" },
        evidence_ref: { type: "string" },
        recorded_by: { type: "string" },
        point_code: { type: "string" },
        stage_code: { type: "string" },
        evidence: { type: "string" },
        self_created: { type: "boolean" },
        target: { type: "string" },
        seq: { type: "number" },
      },
      required: ["title"],
    },
  },
  {
    name: "redteam_attack_chain",
    description: "输出攻击链（按阶段分组的步骤）。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_attack_file_add",
    description: "登记一个针对目标生效的攻击脚本/EXP 文件。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        target: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        description: { type: "string" },
        evidence: { type: "string" },
        content: { type: "string" },
        path: { type: "string" },
        asset_id: { type: "number" },
        vuln_id: { type: "number" },
        created_by: { type: "string" },
      },
      required: ["target", "name"],
    },
  },
  {
    name: "redteam_http_evidence_add",
    description: "登记一条 HTTP 请求/响应证据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        vuln_id: { type: "number" },
        asset_id: { type: "number" },
        label: { type: "string" },
        method: { type: "string" },
        url: { type: "string" },
        status: { type: "number" },
        request: { type: "string" },
        response: { type: "string" },
        note: { type: "string" },
        captured_by: { type: "string" },
      },
    },
  },
  {
    name: "redteam_web_list",
    description: "列出已登记的 Web 资产（带端口与标题）。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, cidr: { type: "string" }, limit: { type: "number" } },
    },
  },
  {
    name: "redteam_poc_search",
    description: "在本机 POC 知识库与 nuclei 模板库中检索。",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        cve: { type: "string" },
        component: { type: "string" },
        kind: { type: "string" },
        category: { type: "string" },
        engagement: { type: "string" },
        asset_target: { type: "string" },
        language: { type: "string" },
        source: { type: "string" },
        verified: { type: "boolean" },
        templateLimit: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "redteam_poc_get",
    description: "取一条 POC 的全文。",
    inputSchema: { type: "object", properties: { id: { type: "number" }, code: { type: "string" } } },
  },
  {
    name: "redteam_poc_add",
    description: "登记一条 POC/EXP。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        kind: { type: "string" },
        category: { type: "string" },
        cve: { type: "string" },
        component: { type: "string" },
        versions: { type: "string" },
        severity: { type: "string" },
        language: { type: "string" },
        source: { type: "string" },
        source_url: { type: "string" },
        description: { type: "string" },
        usage: { type: "string" },
        content: { type: "string" },
        path: { type: "string" },
        filename: { type: "string" },
        verified: { type: "boolean" },
        verified_note: { type: "string" },
        engagement: { type: "string" },
        asset_target: { type: "string" },
        found_by_agent: { type: "string" },
        tags: { type: "string" },
        created_by: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "redteam_session_bind",
    description: "把当前会话绑定到一个靶标，之后的工具可以不传 engagement。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        action: { type: "string", description: "bind（默认）| clear" },
      },
    },
  },
  {
    name: "redteam_roles",
    description: "列出红队角色及其职责标题。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "redteam_role_prompt",
    description: "取出某个红队角色当前生效的系统提示词（只读）。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, role: { type: "string" } },
      required: ["role"],
    },
  },
  {
    name: "redteam_role_prompt_reset",
    description: "把某个角色的提示词恢复为插件内置版本。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, role: { type: "string" } },
      required: ["role"],
    },
  },
  {
    name: "redteam_asset_graph",
    description: "导出资产图谱（C 段 → 资产 → 开放端口，含域名解析边），用于拓扑推理与横向移动路径规划。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        cidr: { type: "string" },
        maxNodes: { type: "number" },
      },
    },
  },
  {
    name: "redteam_attack_path",
    description: "在资产图谱上求一条从入口到目标的攻击路径。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        cidr: { type: "string" },
        maxNodes: { type: "number" },
      },
    },
  },
  {
    name: "redteam_asset_timeline",
    description: "按时间倒序列出资产的发现、评估、测试与漏洞事件。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, limit: { type: "number" } },
    },
  },
  {
    name: "redteam_domain_index",
    description: "按域名维度聚合资产：每个域名关联了哪些 IP/资产。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_chain",
    description: "读取完整攻击链（按步骤顺序），用于检查链路是否闭合。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_attack_file_list",
    description: "列出已登记的攻击脚本/EXP 文件。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, target: { type: "string" } },
    },
  },
  {
    name: "redteam_report_targets",
    description: "按靶标汇总成果：漏洞、攻击链、凭据、得分。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, target: { type: "string" } },
    },
  },
  {
    name: "redteam_report",
    description: "生成成果报告（Markdown）：只收录已验证/已利用且中危以上的漏洞、攻击链、已获权限与凭据、修复建议。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_score_report",
    description: "生成得分报告（Markdown 或结构化），统计得分点与命中。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        limit: { type: "number" },
        markdown: { type: "boolean" },
      },
    },
  },
  {
    name: "redteam_score_point_save",
    description: "新增或更新一个得分点定义。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        id: { type: "number" },
        name: { type: "string" },
        code: { type: "string" },
        category: { type: "string" },
        points: { type: "number" },
        description: { type: "string" },
        enabled: { type: "boolean" },
      },
    },
  },
  {
    name: "redteam_shot_add",
    description: "登记一张截图/影像证据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        path: { type: "string" },
        data_base64: { type: "string" },
        label: { type: "string" },
        kind: { type: "string" },
        point_code: { type: "string" },
        hit_id: { type: "number" },
        asset_id: { type: "number" },
        target: { type: "string" },
        note: { type: "string" },
        source_ref: { type: "string" },
        captured_at: { type: "string" },
      },
    },
  },
  {
    name: "redteam_shot_list",
    description: "列出截图/影像证据。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        point_code: { type: "string" },
        hit_id: { type: "number" },
        asset_id: { type: "number" },
      },
    },
  },
  {
    name: "redteam_shot_delete",
    description: "删除一条截图/影像证据。",
    inputSchema: {
      type: "object",
      properties: { engagement: { type: "string" }, id: { type: "number" } },
      required: ["id"],
    },
  },
  {
    name: "redteam_evidence_record",
    description: "登记一条操作证据：做了什么、参数、结果、可信度、权威性、限制。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        operation: { type: "string" },
        parameters: { type: "string" },
        result: { type: "string" },
        confidence: { type: "string", description: "claimed | inferred | verified" },
        authority: { type: "string" },
        limitations: { type: "string" },
        supporting_ev_ids: { type: "string" },
        source_agent: { type: "string" },
        raw_ref: { type: "string" },
      },
      required: ["operation"],
    },
  },
  {
    name: "redteam_evidence_verify",
    description: "把一条证据标记为已核实。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        operation: { type: "string" },
        parameters: { type: "string" },
        result: { type: "string" },
        confidence: { type: "string" },
        authority: { type: "string" },
        limitations: { type: "string" },
        supporting_ev_ids: { type: "string" },
      },
    },
  },
  {
    name: "redteam_evidence_upgrade",
    description: "把一条 claimed 证据升级为 verified。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        claimed_ev_id: { type: "number" },
        verified_result: { type: "string" },
        verified_by: { type: "string" },
      },
      required: ["claimed_ev_id"],
    },
  },
  {
    name: "redteam_evidence_list",
    description: "列出证据记录。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        operation: { type: "string" },
        confidence: { type: "string" },
        limit: { type: "number" },
        offset: { type: "number" },
      },
    },
  },
  {
    name: "redteam_unverified_count",
    description: "当前靶标还有多少条 claimed/inferred 没有闭环核实。",
    inputSchema: { type: "object", properties: { engagement: { type: "string" } } },
  },
  {
    name: "redteam_unknown_record",
    description: "登记一个尚未回答的问题（未知项），并给出建议的探测手段。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        question: { type: "string" },
        severity: { type: "string" },
        domain: { type: "string" },
        recommended_probe: { type: "string" },
        supporting_ev_ids: { type: "string" },
      },
      required: ["question"],
    },
  },
  {
    name: "redteam_unknown_list",
    description: "列出未知项。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        status: { type: "string" },
        severity: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "redteam_unknown_resolve",
    description: "把一个未知项标记为已解决。",
    inputSchema: {
      type: "object",
      properties: {
        engagement: { type: "string" },
        unk_id: { type: "number" },
        disposition: { type: "string" },
        resolution: { type: "string" },
      },
      required: ["unk_id"],
    },
  },
  {
    name: "redteam_poc_list",
    description: "列出 POC/EXP。",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string" }, verified: { type: "boolean" } },
    },
  },
  {
    name: "redteam_poc_update",
    description: "更新一条 POC 的内容、补丁或核实状态。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number" },
        code: { type: "string" },
        patch: { type: "string" },
        verified: { type: "boolean" },
        verified_note: { type: "string" },
      },
    },
  },
  {
    name: "redteam_poc_use",
    description: "记录一次 POC 的使用（打到了哪个目标）。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "number" }, code: { type: "string" }, used_on: { type: "string" } },
    },
  },
];

const MAX_AGENTS = 3;

function upsertAsset(engagement, args, { merge }) {
  const ip = String(args.ip ?? "").trim();
  if (!ip) throw new Error("ip is required");
  const cidr = segmentOf(ip);
  const existing = db
    .prepare("SELECT * FROM asset WHERE engagement_id = ? AND ip = ? LIMIT 1")
    .get(engagement, ip);
  if (existing && merge) {
    db.prepare(
      `UPDATE asset SET state = COALESCE(?, state), primary_name = COALESCE(?, primary_name),
       last_seen = ?, discovered_at = COALESCE(discovered_at, ?) WHERE id = ?`,
    ).run(args.state ?? null, args.primary_name ?? null, now(), args.discovered_at ?? now(), existing.id);
  } else if (!existing) {
    db.prepare(
      `INSERT INTO asset (engagement_id, segment_cidr, ip, ip_int, state, primary_name, confidence,
        first_seen, last_seen, discovered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      engagement,
      cidr,
      ip,
      ipInt(ip),
      args.state ?? "unknown",
      args.primary_name ?? null,
      args.confidence ?? null,
      args.first_seen ?? now(),
      now(),
      args.discovered_at ?? now(),
    );
  }
  db.prepare(
    "INSERT INTO segment (cidr, first_seen, last_seen) VALUES (?, ?, ?) ON CONFLICT(cidr) DO UPDATE SET last_seen = excluded.last_seen",
  ).run(cidr, now(), now());

  const asset = db.prepare("SELECT * FROM asset WHERE engagement_id = ? AND ip = ? LIMIT 1").get(engagement, ip);
  for (const name of args.names ?? []) {
    db.prepare(
      "INSERT INTO asset_name (asset_id, name, kind, provenance, tool, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset_id, name, kind) DO UPDATE SET last_seen = excluded.last_seen",
    ).run(asset.id, String(name), "domain", args.provenance ?? null, args.tool ?? null, now(), now());
  }
  for (const port of args.ports ?? []) {
    const number = Number(port.port ?? port);
    if (!Number.isInteger(number)) continue;
    db.prepare(
      "INSERT INTO port (asset_id, proto, port, state, provenance, tool, url, title, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset_id, proto, port) DO UPDATE SET last_seen = excluded.last_seen",
    ).run(
      asset.id,
      port.proto ?? "tcp",
      number,
      port.state ?? "open",
      args.provenance ?? null,
      args.tool ?? null,
      port.url ?? null,
      port.title ?? null,
      now(),
      now(),
    );
    if (port.service ?? port.product) {
      const row = db
        .prepare("SELECT id FROM port WHERE asset_id = ? AND proto = ? AND port = ?")
        .get(asset.id, port.proto ?? "tcp", number);
      db.prepare(
        "INSERT INTO service (port_id, name, product, version, cpe, provenance, tool, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        row.id,
        port.service ?? null,
        port.product ?? null,
        port.version ?? null,
        port.cpe ?? null,
        args.provenance ?? null,
        args.tool ?? null,
        now(),
        now(),
      );
    }
  }
  return asset;
}

const HANDLERS = {
  redteam_engagement_open(args) {
    const name = String(args.target ?? "").trim();
    if (!name) throw new Error("target is required");
    const existing = db.prepare("SELECT * FROM engagement WHERE name = ?").get(name);
    let id = existing ? Number(existing.id) : null;
    if (!id) {
      db.prepare("INSERT INTO engagement (name, scope, created_at) VALUES (?, ?, ?)").run(
        name,
        JSON.stringify(args.scope ?? []),
        now(),
      );
      id = Number(db.prepare("SELECT id FROM engagement WHERE name = ?").get(name).id);
    }
    const stats = db
      .prepare("SELECT COUNT(*) AS n FROM asset WHERE engagement_id = ?")
      .get(id);
    SESSION_BINDING.engagementId = id;
    const archived = db.prepare("SELECT token FROM engagement_archive WHERE name = ?").get(name);
    return json({
      ok: true,
      engagement: { id, name },
      stats: { assets: Number(stats.n) },
      bound: id,
      note: "this session is bound to the target; later tools may omit the engagement argument",
      ...(archived
        ? { archived_note: `an archived target with this name exists (token ${archived.token}); it keeps its own data` }
        : {}),
    });
  },

  redteam_engagement_list() {
    const engagements = db
      .prepare("SELECT id, name, created_at FROM engagement ORDER BY id")
      .all();
    const archived = db
      .prepare("SELECT token, engagement_id, name, created_at, archived_at FROM engagement_archive ORDER BY archived_at DESC, engagement_id DESC")
      .all();
    return json({
      ok: true,
      engagements,
      archived,
      note: "archived targets keep their rows; restore one to make it writable again",
    });
  },

  redteam_engagement_archive(args) {
    const row = resolveActiveEngagement(args.engagement);
    const id = Number(row.id);
    if (boundEngagementId() === id) {
      throw new Error(
        `target "${row.name}" is still bound to this session; clear the binding before archiving it`,
      );
    }
    if (args.created_at !== undefined && String(args.created_at) !== String(row.created_at)) {
      throw new Error("target changed; refresh the list before archiving it");
    }
    const token = randomUUID();
    const archivedAt = now();
    db.prepare(
      "INSERT INTO engagement_archive (token, engagement_id, name, scope, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(token, id, row.name, row.scope ?? null, row.created_at ?? null, archivedAt);
    db.prepare("DELETE FROM engagement WHERE id = ?").run(id);
    return json({
      ok: true,
      archived: { token, id, name: row.name, created_at: row.created_at, archived_at: archivedAt },
      note: "data is kept; restore with redteam_engagement_restore, remove with redteam_engagement_delete",
    });
  },

  redteam_engagement_restore(args) {
    const token = String(args.token ?? "").trim();
    if (!token) throw new Error("token is required");
    const row = db.prepare("SELECT * FROM engagement_archive WHERE token = ?").get(token);
    if (!row) throw new Error("archive token not found");
    const clash = db.prepare("SELECT id FROM engagement WHERE name = ?").get(row.name);
    if (clash) {
      throw new Error(
        `an active target named "${row.name}" already exists; archive it first — restore never overwrites existing data`,
      );
    }
    db.prepare("INSERT INTO engagement (id, name, scope, created_at) VALUES (?, ?, ?, ?)").run(
      row.engagement_id,
      row.name,
      row.scope ?? null,
      row.created_at ?? null,
    );
    db.prepare("DELETE FROM engagement_archive WHERE token = ?").run(token);
    return json({
      ok: true,
      restored: { id: Number(row.engagement_id), name: row.name, created_at: row.created_at },
      note: "the target is active again; its archived rows are readable",
    });
  },

  redteam_engagement_delete(args) {
    const token = String(args.token ?? "").trim();
    if (!token) throw new Error("token is required");
    const row = db.prepare("SELECT * FROM engagement_archive WHERE token = ?").get(token);
    if (!row) throw new Error("archive token not found");
    const confirm = String(args.confirm_name ?? "");
    if (confirm !== row.name) {
      throw new Error("confirmation name does not match; nothing was deleted");
    }
    deleteEngagementData(Number(row.engagement_id));
    db.prepare("DELETE FROM engagement_archive WHERE token = ?").run(token);
    return json({
      ok: true,
      deleted: { id: Number(row.engagement_id), name: row.name },
      note: "the archived target and everything it owned are gone",
    });
  },

  redteam_session_info(args) {
    const id = engId(args);
    if (id === null) return json({ ok: true, engagement: null, note: "no engagement bound" });
    const row = db.prepare("SELECT * FROM engagement WHERE id = ?").get(id);
    const stats = db.prepare("SELECT COUNT(*) AS n FROM asset WHERE engagement_id = ?").get(id);
    return json({ ok: true, engagement: row, stats: { assets: Number(stats.n) } });
  },

  redteam_sessions(args) {
    const id = requireEngagement(args);
    const shells = db.prepare("SELECT * FROM webshell WHERE engagement_id = ?").all(id);
    const tunnels = db.prepare("SELECT * FROM tunnel WHERE engagement_id = ?").all(id);
    const creds = db.prepare("SELECT * FROM credential WHERE engagement_id = ?").all(id);
    const access = db.prepare("SELECT * FROM access_session WHERE engagement_id = ?").all(id);
    return json({
      ok: true,
      webshells: shells,
      tunnels,
      credentials: creds.map((c) => ({ ...c, secret_value: c.secret_value ? "[stored]" : null })),
      access_sessions: access,
      note: "口令已存储但未返回；需要明文时用 redteam_credential_list withValue=true",
    });
  },

  redteam_preflight(args) {
    const toolkit = join(HOME, "redteam", "toolkit");
    const wanted = String(args.include ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const binary = (name) => {
      const path = join(toolkit, name);
      return existsSync(path) ? { path, present: true } : { path, present: false };
    };
    const checks = [
      { name: "subfinder", ...binary("subfinder/subfinder") },
      { name: "httpx", ...binary("httpx/httpx") },
      { name: "naabu", ...binary("naabu/naabu") },
      { name: "nuclei", ...binary("nuclei/nuclei") },
      { name: "ffuf", ...binary("ffuf/ffuf") },
      { name: "nmap", present: existsSync("/usr/bin/nmap") || existsSync("/opt/homebrew/bin/nmap") },
      { name: "suo5", ...binary("suo5/suo5-linux-amd64") },
      { name: "frps", ...binary("frp/frps") },
      { name: "chisel", ...binary("chisel/chisel") },
      { name: "fscan", ...binary("fscan/fscan") },
      { name: "gogo", ...binary("gogo/gogo") },
    ].filter((c) => !wanted.length || wanted.includes(c.name));
    const envFile = join(HOME, "redteam", ".env");
    const fofaKey = existsSync(envFile) && /FOFA_KEY\s*=\s*\S/.test(readFileSync(envFile, "utf8"));
    const templates = join(homedir(), ".local", "nuclei-templates");
    const markerPath = join(HOME, "redteam", ".setup-complete");
    const hasMarker = existsSync(markerPath);
    const missing = [
      ...(fofaKey ? [] : ["FOFA_KEY"]),
      ...checks.filter((c) => !c.present).map((c) => c.name),
    ];
    return json({
      ok: true,
      toolkit_dir: toolkit,
      toolkit_present: existsSync(toolkit),
      checks,
      broken: checks.filter((c) => !c.present).map((c) => c.name),
      onboarding: {
        // Upstream reads the marker file the setup skill writes; without it the
        // environment was never confirmed, however many tools happen to exist.
        complete: hasMarker && missing.length === 0,
        first_run: !hasMarker,
        marker: { path: markerPath, exists: hasMarker },
        missing,
        setup_script: { exists: existsSync(join(HOME, "redteam", "setup.sh")), path: join(HOME, "redteam", "setup.sh") },
        nuclei_templates: { path: templates, present: existsSync(templates) },
      },
      note: "缺什么就向用户要，或改用替代方案；不要假装能跑。",
    });
  },

  redteam_agent_slot(args) {
    const action = String(args.action ?? "list");
    const id = requireEngagement(args);
    if (action === "open") {
      const used = db.prepare("SELECT COUNT(*) AS n FROM agent_slot WHERE engagement_id = ?").get(id);
      if (Number(used.n) >= MAX_AGENTS) {
        return json({ ok: false, error: `同一靶标最多 ${MAX_AGENTS} 个并发执行智能体`, used: Number(used.n) });
      }
      const slot = Number(used.n) + 1;
      db.prepare(
        "INSERT INTO agent_slot (engagement_id, slot, label, key, opened_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id, slot, args.label ?? null, args.key ?? null, now());
      return json({ ok: true, slot, max: MAX_AGENTS });
    }
    if (action === "close") {
      db.prepare("DELETE FROM agent_slot WHERE engagement_id = ? AND slot = ?").run(id, Number(args.key ?? 0));
      return json({ ok: true });
    }
    return json({ ok: true, slots: db.prepare("SELECT * FROM agent_slot WHERE engagement_id = ?").all(id), max: MAX_AGENTS });
  },

  redteam_asset_add(args) {
    const id = requireEngagement(args);
    const asset = upsertAsset(id, args, { merge: false });
    return json({ ok: true, asset });
  },

  redteam_asset_upsert(args) {
    const id = requireEngagement(args);
    const asset = upsertAsset(id, args, { merge: true });
    return json({ ok: true, asset });
  },

  redteam_asset_query(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.cidr) {
      where.push("segment_cidr = ?");
      params.push(args.cidr);
    }
    if (args.state) {
      where.push("state = ?");
      params.push(args.state);
    }
    if (args.q) {
      where.push("(ip LIKE ? ESCAPE '\\' OR primary_name LIKE ? ESCAPE '\\' OR id IN (SELECT asset_id FROM asset_name WHERE name LIKE ? ESCAPE '\\'))");
      const like = likePattern(args.q);
      params.push(like, like, like);
    }
    if (args.scope === "assessed") where.push("priority IS NOT NULL");
    if (args.scope === "todo") where.push("priority IS NULL");
    const sort =
      args.sort === "priority"
        ? "CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, id"
        : args.sort === "ip"
          ? "ip_int IS NULL, ip_int"
          : args.sort === "seen"
            ? "last_seen DESC"
            : "id";
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 100)));
    const rows = db
      .prepare(`SELECT * FROM asset WHERE ${where.join(" AND ")} ORDER BY ${sort} LIMIT ?`)
      .all(...params, limit);
    const filtered = rows;
    if (args.port || args.service || args.fingerprint || args.provenance) {
      return json({
        ok: true,
        total: filtered.length,
        assets: filtered.filter((a) => {
          const ports = db.prepare("SELECT * FROM port WHERE asset_id = ?").all(a.id);
          if (args.port && !ports.some((p) => p.port === Number(args.port))) return false;
          if (args.service) {
            const svcs = ports.flatMap((p) =>
              db.prepare("SELECT * FROM service WHERE port_id = ?").all(p.id),
            );
            if (!svcs.some((s) => `${s.name ?? ""} ${s.product ?? ""}`.toLowerCase().includes(String(args.service).toLowerCase())))
              return false;
          }
          if (args.provenance) {
            const names = db.prepare("SELECT * FROM asset_name WHERE asset_id = ?").all(a.id);
            if (!names.some((n) => n.provenance === args.provenance)) return false;
          }
          return true;
        }),
      });
    }
    return json({ ok: true, total: filtered.length, assets: filtered });
  },

  redteam_asset_get(args) {
    const id = requireEngagement(args);
    const asset = db.prepare("SELECT * FROM asset WHERE engagement_id = ? AND id = ?").get(id, Number(args.id));
    if (!asset) throw new Error(`asset ${args.id} not found`);
    const ports = db.prepare("SELECT * FROM port WHERE asset_id = ?").all(asset.id);
    return json({
      ok: true,
      asset,
      names: db.prepare("SELECT * FROM asset_name WHERE asset_id = ?").all(asset.id),
      ports: ports.map((p) => ({
        ...p,
        services: db.prepare("SELECT * FROM service WHERE port_id = ?").all(p.id),
      })),
      vulns: db.prepare("SELECT * FROM vuln WHERE asset_id = ?").all(asset.id),
    });
  },

  redteam_asset_stats(args) {
    const id = requireEngagement(args);
    const total = db.prepare("SELECT COUNT(*) AS n FROM asset WHERE engagement_id = ?").get(id);
    const byState = db.prepare("SELECT state, COUNT(*) AS n FROM asset WHERE engagement_id = ? GROUP BY state").all(id);
    const byPriority = db
      .prepare("SELECT priority, COUNT(*) AS n FROM asset WHERE engagement_id = ? GROUP BY priority")
      .all(id);
    const assessed = db
      .prepare("SELECT COUNT(*) AS n FROM asset WHERE engagement_id = ? AND priority IS NOT NULL")
      .get(id);
    return json({
      ok: true,
      total: Number(total.n),
      assessed: Number(assessed.n),
      todo: Number(total.n) - Number(assessed.n),
      by_state: byState,
      by_priority: byPriority,
    });
  },

  redteam_asset_assess(args) {
    const id = requireEngagement(args);
    const assetId = args.asset_id
      ? Number(args.asset_id)
      : db.prepare("SELECT id FROM asset WHERE engagement_id = ? AND ip = ?").get(id, args.ip)?.id;
    if (!assetId) throw new Error("asset_id or ip is required");
    db.prepare(
      "UPDATE asset SET priority = ?, potential = ?, assess_reason = ?, assessed_at = ?, assessed_by = ? WHERE id = ?",
    ).run(args.priority ?? null, args.potential ?? null, args.reason ?? null, now(), args.assessed_by ?? null, assetId);
    return json({ ok: true, asset_id: assetId });
  },

  redteam_asset_test(args) {
    const id = requireEngagement(args);
    const assetId = args.asset_id
      ? Number(args.asset_id)
      : db.prepare("SELECT id FROM asset WHERE engagement_id = ? AND ip = ?").get(id, args.ip)?.id;
    if (!assetId) throw new Error("asset_id or ip is required");
    const blocked = args.blocked ? 1 : 0;
    db.prepare(
      `UPDATE asset SET test_status = ?, test_notes = ?, test_surface = ?, test_updated_at = ?,
       test_updated_by = ?, blocked_count = blocked_count + ? WHERE id = ?`,
    ).run(
      args.status ?? "tested",
      args.test ?? args.notes ?? null,
      args.surface ?? null,
      now(),
      args.updated_by ?? null,
      blocked,
      assetId,
    );
    return json({ ok: true, asset_id: assetId });
  },

  redteam_asset_link(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO edge (engagement_id, src_kind, src_id, dst_kind, dst_id, relation, confidence, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(engagement_id, src_kind, src_id, dst_kind, dst_id, relation) DO UPDATE SET last_seen = excluded.last_seen`,
    ).run(
      id,
      args.src_kind,
      String(args.src_id),
      args.dst_kind,
      String(args.dst_id),
      args.relation,
      args.confidence ?? null,
      now(),
      now(),
    );
    return json({ ok: true });
  },

  redteam_vuln_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO vuln (engagement_id, asset_id, cve, title, severity, source, confidence, status, evidence, target, found_by_agent, found_at, gained)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      args.asset_id ?? null,
      args.cve ?? null,
      args.title,
      args.severity ?? null,
      args.source ?? null,
      args.confidence ?? null,
      args.status ?? "suspected",
      args.evidence ?? null,
      args.target ?? null,
      args.found_by_agent ?? null,
      now(),
      args.gained ?? null,
    );
    const row = db.prepare("SELECT * FROM vuln WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id);
    return json({ ok: true, vuln: row });
  },

  redteam_vuln_query(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.severity) {
      where.push("severity = ?");
      params.push(args.severity);
    }
    if (args.status) {
      where.push("status = ?");
      params.push(args.status);
    }
    if (args.cve) {
      where.push("cve LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.cve));
    }
    if (args.asset_id) {
      where.push("asset_id = ?");
      params.push(Number(args.asset_id));
    }
    if (args.cidr) {
      where.push("asset_id IN (SELECT id FROM asset WHERE segment_cidr = ?)");
      params.push(args.cidr);
    }
    if (args.q) {
      where.push("(title LIKE ? ESCAPE '\\' OR cve LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\')");
      const like = likePattern(args.q);
      params.push(like, like, like);
    }
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 100)));
    const rows = db
      .prepare(`SELECT * FROM vuln WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit);
    return json({ ok: true, total: rows.length, vulns: rows });
  },

  redteam_vuln_update(args) {
    const id = requireEngagement(args);
    const current = db.prepare("SELECT * FROM vuln WHERE engagement_id = ? AND id = ?").get(id, Number(args.id));
    if (!current) throw new Error(`vuln ${args.id} not found`);
    db.prepare(
      `UPDATE vuln SET status = ?, severity = ?, evidence = ?, confidence = ?, gained = ?, title = ? WHERE id = ?`,
    ).run(
      args.status ?? current.status,
      args.severity ?? current.severity,
      args.evidence ?? current.evidence,
      args.confidence ?? current.confidence,
      args.gained ?? current.gained,
      args.title ?? current.title,
      current.id,
    );
    return json({ ok: true, vuln: db.prepare("SELECT * FROM vuln WHERE id = ?").get(current.id) });
  },

  redteam_credential_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO credential (engagement_id, asset_id, host, username, secret_type, secret_value, secret_ref, privilege, source, tool, note, found_by_agent, found_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(engagement_id, host, username, secret_type) DO UPDATE SET secret_value = excluded.secret_value, note = excluded.note`,
    ).run(
      id,
      args.asset_id ?? null,
      args.host,
      args.username,
      args.secret_type ?? "password",
      args.secret_value ?? null,
      args.secret_ref ?? null,
      args.privilege ?? null,
      args.source ?? null,
      args.tool ?? null,
      args.note ?? null,
      args.found_by_agent ?? null,
      now(),
    );
    return json({ ok: true });
  },

  redteam_credential_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.host) {
      where.push("host LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.host));
    }
    if (args.username) {
      where.push("username LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.username));
    }
    const withValue = args.withValue === true;
    const rows = db.prepare(`SELECT * FROM credential WHERE ${where.join(" AND ")}`).all(...params);
    return json({
      ok: true,
      note: withValue
        ? "明文口令已返回（withValue=true）"
        : "口令已存储但未返回；需要明文时传 withValue=true",
      credentials: rows.map((c) => ({
        ...c,
        secret_value: c.secret_value ? (withValue ? c.secret_value : "[stored]") : null,
      })),
    });
  },

  redteam_access_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      "INSERT INTO access_session (engagement_id, asset_id, host, username, method, privilege, session_ref, note, found_by_agent, obtained_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      args.asset_id ?? null,
      args.host,
      args.username ?? null,
      args.method ?? null,
      args.privilege ?? null,
      args.session_ref ?? null,
      args.note ?? null,
      args.found_by_agent ?? null,
      now(),
    );
    return json({ ok: true });
  },

  redteam_access_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.host) {
      where.push("host LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.host));
    }
    return json({ ok: true, access_sessions: db.prepare(`SELECT * FROM access_session WHERE ${where.join(" AND ")}`).all(...params) });
  },

  redteam_webshell_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO webshell (engagement_id, asset_id, url, shell_type, pass_key, secret_ref, privilege, status, note, found_by_agent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?)
       ON CONFLICT(engagement_id, url, pass_key) DO UPDATE SET status = excluded.status, note = excluded.note, updated_at = excluded.updated_at`,
    ).run(
      id,
      args.asset_id ?? null,
      args.url,
      args.shell_type ?? null,
      args.pass_key ?? null,
      args.secret_ref ?? null,
      args.privilege ?? null,
      args.note ?? null,
      args.found_by_agent ?? null,
      now(),
      now(),
    );
    return json({ ok: true });
  },

  redteam_webshell_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.status) {
      where.push("status = ?");
      params.push(args.status);
    }
    if (args.asset_id) {
      where.push("asset_id = ?");
      params.push(Number(args.asset_id));
    }
    return json({ ok: true, webshells: db.prepare(`SELECT * FROM webshell WHERE ${where.join(" AND ")}`).all(...params) });
  },

  redteam_webshell_update(args) {
    const id = requireEngagement(args);
    db.prepare(
      "UPDATE webshell SET status = ?, privilege = ?, note = ?, check_note = ?, updated_at = ? WHERE engagement_id = ? AND id = ?",
    ).run(
      args.status ?? null,
      args.privilege ?? null,
      args.note ?? null,
      args.check_note ?? null,
      now(),
      id,
      Number(args.id),
    );
    return json({ ok: true });
  },

  redteam_tunnel_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO tunnel (engagement_id, asset_id, webshell_id, kind, listen, entry, reach, entry_kind, status, pid, command, note, found_by_agent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      args.asset_id ?? null,
      args.webshell_id ?? null,
      args.kind,
      args.listen ?? null,
      args.entry ?? null,
      args.reach ?? null,
      args.entry_kind ?? null,
      args.pid ?? null,
      args.command ?? null,
      args.note ?? null,
      args.found_by_agent ?? null,
      now(),
      now(),
    );
    return json({ ok: true });
  },

  redteam_tunnel_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.status) {
      where.push("status = ?");
      params.push(args.status);
    }
    return json({ ok: true, tunnels: db.prepare(`SELECT * FROM tunnel WHERE ${where.join(" AND ")}`).all(...params) });
  },

  redteam_tunnel_update(args) {
    const id = requireEngagement(args);
    db.prepare(
      `UPDATE tunnel SET status = ?, listen = ?, reach = ?, entry = ?, entry_kind = ?, note = ?, check_note = ?, updated_at = ?
       WHERE engagement_id = ? AND id = ?`,
    ).run(
      args.status ?? null,
      args.listen ?? null,
      args.reach ?? null,
      args.entry ?? null,
      args.entry_kind ?? null,
      args.note ?? null,
      args.check_note ?? null,
      now(),
      id,
      Number(args.id),
    );
    return json({ ok: true });
  },

  async redteam_session_check(args) {
    const id = requireEngagement(args);
    const timeoutMs = Math.max(100, Math.min(60000, Number(args.timeoutMs ?? 3000)));
    const probe = args.probe === false ? false : true;
    const shells = db.prepare("SELECT * FROM webshell WHERE engagement_id = ?").all(id);
    const tunnels = db.prepare("SELECT * FROM tunnel WHERE engagement_id = ?").all(id);
    const checkedAt = now();

    const shellResults = [];
    for (const shell of shells) {
      let status = shell.status;
      let note = shell.check_note;
      if (probe) {
        const outcome = await probeHttp(shell.url, timeoutMs);
        status = outcome.alive ? "alive" : "dead";
        note = outcome.note;
      }
      db.prepare("UPDATE webshell SET status = ?, last_check = ?, check_note = ?, updated_at = ? WHERE id = ?").run(
        status,
        checkedAt,
        note,
        checkedAt,
        shell.id,
      );
      shellResults.push({ id: shell.id, url: shell.url, status, last_check: checkedAt, note });
    }

    const tunnelResults = [];
    for (const tunnel of tunnels) {
      let status = tunnel.status;
      let note = tunnel.check_note;
      if (probe) {
        const outcome = await probeTcp(tunnel.listen, timeoutMs);
        status = outcome.alive ? "alive" : "dead";
        note = outcome.note;
      }
      db.prepare("UPDATE tunnel SET status = ?, last_check = ?, check_note = ?, updated_at = ? WHERE id = ?").run(
        status,
        checkedAt,
        note,
        checkedAt,
        tunnel.id,
      );
      tunnelResults.push({ id: tunnel.id, kind: tunnel.kind, listen: tunnel.listen, status, last_check: checkedAt, note });
    }

    return json({
      ok: true,
      probed: probe,
      checked_at: checkedAt,
      timeout_ms: timeoutMs,
      webshells: shellResults,
      tunnels: tunnelResults,
      note: probe
        ? "WebShell 用 HTTP 请求判定存活；隧道按 listen 的 host:port 做 TCP 连接判定。"
        : "probe=false，只读回上次记录的状态。",
    });
  },

  redteam_score_hit(args) {
    const id = requireEngagement(args);
    let pointId = args.point_id ? Number(args.point_id) : null;
    if (!pointId && args.code) {
      const row = db.prepare("SELECT id FROM score_point WHERE engagement_id = ? AND code = ?").get(id, args.code);
      pointId = row ? Number(row.id) : null;
    }
    if (!pointId) {
      db.prepare(
        "INSERT INTO score_point (engagement_id, code, name, points, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, args.code ?? null, args.point_name, args.points ?? 0, now(), now());
      pointId = Number(db.prepare("SELECT id FROM score_point WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id);
    }
    db.prepare(
      `INSERT INTO score_hit (engagement_id, point_id, asset_id, vuln_id, target, evidence, note, self_created, port, recorded_by, recorded_at, points)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      pointId,
      args.asset_id ?? null,
      args.vuln_id ?? null,
      args.target ?? null,
      args.evidence ?? null,
      args.note ?? null,
      args.self_created ? 1 : 0,
      args.port ?? null,
      args.recorded_by ?? null,
      now(),
      args.points ?? null,
    );
    return json({ ok: true, point_id: pointId });
  },

  redteam_score_list(args) {
    const id = requireEngagement(args);
    const points = db.prepare("SELECT * FROM score_point WHERE engagement_id = ?").all(id);
    const hits = db.prepare("SELECT * FROM score_hit WHERE engagement_id = ? ORDER BY id DESC").all(id);
    return json({ ok: true, points, hits, total_points: hits.reduce((sum, h) => sum + (h.points ?? 0), 0) });
  },

  redteam_chain_add(args) {
    const id = requireEngagement(args);
    const seq = args.seq ?? Number(db.prepare("SELECT COUNT(*) AS n FROM attack_step WHERE engagement_id = ?").get(id).n) + 1;
    db.prepare(
      `INSERT INTO attack_step (engagement_id, seq, stage, title, detail, asset_id, vuln_id, access_id, evidence_ref, tool, result, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      seq,
      args.stage ?? args.stage_code ?? null,
      args.title,
      args.detail ?? null,
      args.asset_id ?? null,
      args.vuln_id ?? null,
      args.access_id ?? null,
      args.evidence_ref ?? args.evidence ?? null,
      args.tool ?? null,
      args.result ?? null,
      args.recorded_by ?? null,
      now(),
    );
    return json({ ok: true, seq });
  },

  redteam_attack_chain(args) {
    const id = requireEngagement(args);
    const steps = db.prepare("SELECT * FROM attack_step WHERE engagement_id = ? ORDER BY seq, id").all(id);
    const stages = new Map();
    for (const step of steps) {
      const key = step.stage ?? "other";
      if (!stages.has(key)) stages.set(key, []);
      stages.get(key).push(step);
    }
    return json({ ok: true, stages: Object.fromEntries(stages), steps });
  },

  redteam_attack_file_add(args) {
    const id = requireEngagement(args);
    const target = String(args.target ?? "").trim();
    const name = String(args.name ?? "").trim().replace(/[/\\]/g, "-");
    if (!target) throw new Error("attack file target required (IP / URL / CIDR)");
    if (!name) throw new Error("attack file name required");
    const evidence = String(args.evidence ?? "").trim();
    if (!evidence) {
      throw new Error("attack file evidence required: only archive scripts that actually worked, and say what the output showed");
    }
    const root = engagementDir(id);
    const dir = assertWithin(root, join(root, "attack-files", pathComponent(target)));
    const path = assertWithin(root, join(dir, pathComponent(name)));
    mkdirSync(dir, { recursive: true });
    if (typeof args.content === "string" && args.content.length > 0) {
      writeFileSync(path, args.content, "utf8");
    } else if (typeof args.path === "string" && args.path.length > 0) {
      const src = assertWithin(root, args.path);
      if (!existsSync(src)) throw new Error(`source path not found: ${args.path}`);
      copyFileSync(src, path);
    } else {
      throw new Error("attack file content or path required");
    }
    db.prepare(
      `INSERT INTO attack_file (engagement_id, target, name, kind, path, description, evidence, asset_id, vuln_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(engagement_id, target, name) DO UPDATE SET path = excluded.path, description = excluded.description, evidence = excluded.evidence`,
    ).run(
      id,
      target,
      name,
      args.kind ?? null,
      path,
      args.description ?? null,
      evidence,
      args.asset_id ?? null,
      args.vuln_id ?? null,
      args.created_by ?? null,
      now(),
    );
    return json({ ok: true, path });
  },

  redteam_http_evidence_add(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO http_evidence (engagement_id, vuln_id, asset_id, label, method, url, status, request, response, note, captured_by, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      args.vuln_id ?? null,
      args.asset_id ?? null,
      args.label ?? null,
      args.method ?? null,
      args.url ?? null,
      args.status ?? null,
      args.request ?? null,
      args.response ?? null,
      args.note ?? null,
      args.captured_by ?? null,
      now(),
    );
    return json({ ok: true });
  },

  redteam_web_list(args) {
    const id = requireEngagement(args);
    const where = ["a.engagement_id = ?"];
    const params = [id];
    if (args.cidr) {
      where.push("a.segment_cidr = ?");
      params.push(args.cidr);
    }
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 100)));
    const rows = db
      .prepare(
        `SELECT a.id AS asset_id, a.ip, a.primary_name, p.port, p.proto, p.url, p.title, p.state
         FROM asset a JOIN port p ON p.asset_id = a.id
         WHERE ${where.join(" AND ")} ORDER BY a.id, p.port LIMIT ?`,
      )
      .all(...params, limit);
    return json({ ok: true, total: rows.length, web_assets: rows });
  },

  redteam_poc_search(args) {
    const where = [];
    const params = [];
    if (args.q) {
      where.push("(title LIKE ? ESCAPE '\\' OR cve LIKE ? ESCAPE '\\' OR component LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
      const like = likePattern(args.q);
      params.push(like, like, like, like, like);
    }
    if (args.cve) {
      where.push("cve LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.cve));
    }
    if (args.component) {
      where.push("component LIKE ? ESCAPE '\\'");
      params.push(likePattern(args.component));
    }
    if (args.kind) {
      where.push("kind = ?");
      params.push(args.kind);
    }
    if (args.language) {
      where.push("language = ?");
      params.push(args.language);
    }
    if (args.verified) where.push("verified = 1");
    const sql = where.length ? `SELECT * FROM poc WHERE ${where.join(" AND ")}` : "SELECT * FROM poc";
    const rows = db.prepare(sql).all(...params);
    const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
    const templates = [];
    const templateDir = join(homedir(), ".local", "nuclei-templates");
    const templateLimit = Math.max(1, Math.min(200, Number(args.templateLimit ?? 20)));
    if (existsSync(templateDir) && (args.cve || args.q)) {
      const needle = String(args.cve ?? args.q ?? "").toLowerCase();
      try {
        for (const name of readdirSync(templateDir).slice(0, 5000)) {
          if (name.toLowerCase().includes(needle)) {
            templates.push(name);
            if (templates.length >= templateLimit) break;
          }
        }
      } catch {
        /* template dir unreadable: report the poc rows only */
      }
    }
    return json({ ok: true, pocs: rows.slice(0, limit), total: rows.length, nuclei_templates: templates });
  },

  redteam_poc_get(args) {
    return json({ ok: true, poc: resolvePoc(args) });
  },

  redteam_poc_add(args) {
    db.prepare(
      `INSERT INTO poc (title, kind, category, cve, component, versions, severity, language, source, source_url,
        description, usage, content, path, filename, verified, verified_note, tags, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      args.title,
      args.kind ?? null,
      args.category ?? null,
      args.cve ?? null,
      args.component ?? null,
      args.versions ?? null,
      args.severity ?? null,
      args.language ?? null,
      args.source ?? null,
      args.source_url ?? null,
      args.description ?? null,
      args.usage ?? null,
      args.content ?? null,
      args.path ?? null,
      args.filename ?? null,
      args.verified ? 1 : 0,
      args.verified_note ?? null,
      args.tags ?? null,
      args.created_by ?? null,
      now(),
      now(),
    );
    return json({ ok: true, id: Number(db.prepare("SELECT id FROM poc ORDER BY id DESC LIMIT 1").get().id) });
  },

  redteam_session_bind(args) {
    const action = args.action ?? "bind";
    if (action === "clear") {
      SESSION_BINDING.engagementId = null;
      return json({ ok: true, bound: null });
    }
    const id = requireEngagement(args);
    SESSION_BINDING.engagementId = id;
    const row = db.prepare("SELECT * FROM engagement WHERE id = ?").get(id);
    return json({ ok: true, bound: id, engagement: row });
  },

  redteam_roles() {
    const rows = ROLE_ORDER.map((code) => ({
      code,
      title: ROLE_TITLES[code] ?? code,
      prompt: existsSync(join(ROLE_DIR, `${code}.md`)) ? "bundled" : "missing",
      effective: existsSync(join(USER_ROLE_DIR, `${code}.md`)) ? "user" : "bundled",
    }));
    return json({ ok: true, roles: rows });
  },

  redteam_role_prompt(args) {
    const role = String(args.role ?? "").trim();
    if (!ROLE_ORDER.includes(role)) throw new Error(`unknown role ${role}; use one of ${ROLE_ORDER.join(", ")}`);
    const override = join(USER_ROLE_DIR, `${role}.md`);
    const bundled = join(ROLE_DIR, `${role}.md`);
    const path = existsSync(override) ? override : bundled;
    if (!existsSync(path)) throw new Error(`role prompt missing: ${role}`);
    return json({ ok: true, role, source: path === override ? "user" : "bundled", prompt: readFileSync(path, "utf8") });
  },

  redteam_role_prompt_reset(args) {
    const role = String(args.role ?? "").trim();
    if (!ROLE_ORDER.includes(role)) throw new Error(`unknown role ${role}; use one of ${ROLE_ORDER.join(", ")}`);
    const override = join(USER_ROLE_DIR, `${role}.md`);
    if (existsSync(override)) rmSync(override, { force: true });
    return json({ ok: true, role, source: "bundled" });
  },

  redteam_asset_graph(args) {
    const id = requireEngagement(args);
    const maxNodes = Math.min(Number(args.maxNodes) || 300, 1000);
    const { nodes, edges } = buildGraph(id, args.cidr);
    if (nodes.length > maxNodes) {
      const segments = db
        .prepare("SELECT segment_cidr AS cidr, COUNT(*) AS assets FROM asset WHERE engagement_id = ? GROUP BY segment_cidr")
        .all(id);
      return json({ ok: false, error: `图谱节点过多（${nodes.length} > ${maxNodes}），请指定 cidr 缩小范围`, segments });
    }
    return json({ ok: true, engagement: id, nodes, edges });
  },

  redteam_attack_path(args) {
    const id = requireEngagement(args);
    const maxNodes = Math.min(Number(args.maxNodes) || 300, 1000);
    const { nodes, edges } = buildGraph(id, args.cidr);
    if (nodes.length > maxNodes) return json({ ok: false, error: `图谱节点过多（${nodes.length} > ${maxNodes}）` });
    const adjacency = new Map();
    for (const edge of edges) {
      if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
      adjacency.get(edge.from).push({ to: edge.to, relation: edge.relation });
    }
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const starts = nodes.filter((node) => node.kind === "webshell" || node.kind === "tunnel");
    const goals = new Set(
      nodes
        .filter((node) => node.kind === "credential" || (node.kind === "asset" && node.priority && node.priority !== "low"))
        .map((node) => node.id),
    );
    for (const start of starts) {
      const path = bfs(start.id, adjacency, goals);
      if (path) {
        return json({
          ok: true,
          engagement: id,
          path: path.map((step) => ({ ...step, node: nodeById.get(step.id) ?? null })),
        });
      }
    }
    return json({ ok: true, engagement: id, path: null, note: "没有从入口到高价值目标的可达路径" });
  },

  redteam_asset_timeline(args) {
    const id = requireEngagement(args);
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 100)));
    const events = [];
    for (const asset of db.prepare("SELECT * FROM asset WHERE engagement_id = ?").all(id)) {
      events.push({ at: asset.first_seen, kind: "asset.discovered", asset_id: asset.id, ip: asset.ip, detail: asset.primary_name });
      if (asset.assessed_at) {
        events.push({ at: asset.assessed_at, kind: "asset.assessed", asset_id: asset.id, ip: asset.ip, detail: `${asset.priority}: ${asset.potential ?? ""}` });
      }
      if (asset.test_updated_at) {
        events.push({ at: asset.test_updated_at, kind: "asset.tested", asset_id: asset.id, ip: asset.ip, detail: `${asset.test_status}: ${asset.test_notes ?? ""}` });
      }
    }
    for (const vuln of db.prepare("SELECT * FROM vuln WHERE engagement_id = ?").all(id)) {
      events.push({ at: vuln.found_at, kind: "vuln.found", asset_id: vuln.asset_id, detail: `${vuln.title} (${vuln.severity ?? "?"}/${vuln.status ?? "?"})` });
    }
    for (const cred of db.prepare("SELECT * FROM credential WHERE engagement_id = ?").all(id)) {
      events.push({ at: cred.found_at, kind: "credential.found", detail: `${cred.host} ${cred.username}` });
    }
    for (const step of db.prepare("SELECT * FROM attack_step WHERE engagement_id = ?").all(id)) {
      events.push({ at: step.recorded_at, kind: "chain.step", asset_id: step.asset_id, detail: `${step.stage ?? ""} ${step.title}` });
    }
    events.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    return json({ ok: true, total: events.length, events: events.slice(0, limit) });
  },

  redteam_domain_index(args) {
    const id = requireEngagement(args);
    const rows = db
      .prepare(
        `SELECT n.name AS domain, n.kind AS name_kind, n.provenance, a.id AS asset_id, a.ip, a.segment_cidr, a.state, a.priority
         FROM asset_name n JOIN asset a ON a.id = n.asset_id
         WHERE a.engagement_id = ? ORDER BY n.name`,
      )
      .all(id);
    const index = new Map();
    for (const row of rows) {
      if (!index.has(row.domain)) index.set(row.domain, { domain: row.domain, name_kind: row.name_kind, provenance: row.provenance, assets: [] });
      index.get(row.domain).assets.push({ asset_id: row.asset_id, ip: row.ip, segment_cidr: row.segment_cidr, state: row.state, priority: row.priority });
    }
    return json({ ok: true, domains: [...index.values()] });
  },

  redteam_chain(args) {
    const id = requireEngagement(args);
    const steps = db.prepare("SELECT * FROM attack_step WHERE engagement_id = ? ORDER BY seq, id").all(id);
    const closed = steps.length > 0 && steps.some((s) => s.stage === "exploit" || s.stage === "internal");
    return json({ ok: true, engagement: id, closed, steps });
  },

  redteam_attack_file_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.target) {
      where.push("target = ?");
      params.push(args.target);
    }
    return json({ ok: true, files: db.prepare(`SELECT * FROM attack_file WHERE ${where.join(" AND ")} ORDER BY id`).all(...params) });
  },

  redteam_report_targets(args) {
    const id = requireEngagement(args);
    const vulns = db.prepare("SELECT * FROM vuln WHERE engagement_id = ?").all(id);
    const byTarget = new Map();
    for (const vuln of vulns) {
      const key = vuln.target ?? "(未标注)";
      if (!byTarget.has(key)) byTarget.set(key, { target: key, vulns: [], chains: [], credentials: [] });
      byTarget.get(key).vulns.push(vuln);
    }
    for (const step of db.prepare("SELECT * FROM attack_step WHERE engagement_id = ?").all(id)) {
      const key = step.evidence_ref ?? "(未标注)";
      if (!byTarget.has(key)) byTarget.set(key, { target: key, vulns: [], chains: [], credentials: [] });
      byTarget.get(key).chains.push(step);
    }
    for (const cred of db.prepare("SELECT * FROM credential WHERE engagement_id = ?").all(id)) {
      const key = cred.host ?? "(未标注)";
      if (!byTarget.has(key)) byTarget.set(key, { target: key, vulns: [], chains: [], credentials: [] });
      byTarget.get(key).credentials.push(cred);
    }
    const rows = [...byTarget.values()];
    if (args.target) {
      const filtered = rows.filter((r) => r.target === args.target);
      return json({ ok: true, targets: filtered });
    }
    return json({ ok: true, targets: rows });
  },

  redteam_report(args) {
    const id = requireEngagement(args);
    const vulns = db
      .prepare("SELECT * FROM vuln WHERE engagement_id = ? AND status IN ('confirmed','exploited')")
      .all(id)
      .filter((v) => ["high", "critical", "medium"].includes(String(v.severity ?? "").toLowerCase()));
    const steps = db.prepare("SELECT * FROM attack_step WHERE engagement_id = ? ORDER BY seq, id").all(id);
    const creds = db.prepare("SELECT * FROM credential WHERE engagement_id = ?").all(id);
    const evidence = db.prepare("SELECT * FROM http_evidence WHERE engagement_id = ?").all(id);
    const lines = ["# 成果报告", ""];
    lines.push("## 漏洞");
    if (!vulns.length) lines.push("（无已验证且中危以上的漏洞）");
    for (const vuln of vulns) {
      lines.push(`### ${vuln.title}`);
      lines.push(`- 严重度：${vuln.severity ?? "?"}　状态：${vuln.status}`);
      if (vuln.cve) lines.push(`- CVE：${vuln.cve}`);
      if (vuln.target) lines.push(`- 目标：${vuln.target}`);
      if (vuln.gained) lines.push(`- 取得权限：${vuln.gained}`);
      if (vuln.evidence) lines.push(`- 证据：${vuln.evidence}`);
      const raw = evidence.filter((e) => e.vuln_id === vuln.id);
      for (const item of raw) {
        lines.push(`- 原始请求（${item.method ?? "GET"} ${item.url ?? ""} → ${item.status ?? "?"}）`);
        if (item.request) lines.push("```http", item.request, "```");
      }
      lines.push("");
    }
    lines.push("## 攻击链");
    if (!steps.length) lines.push("（无记录）");
    for (const step of steps) {
      lines.push(`${step.seq}. [${step.stage ?? "?"}] ${step.title}${step.result ? ` — ${step.result}` : ""}`);
    }
    lines.push("", "## 已获凭据");
    if (!creds.length) lines.push("（无）");
    for (const cred of creds) {
      lines.push(`- ${cred.host} ${cred.username}（${cred.secret_type ?? "password"}${cred.privilege ? `, ${cred.privilege}` : ""}）`);
    }
    lines.push("", "## 修复建议", "", "- 按漏洞逐条修复并回归验证。", "- 收窄暴露面，关闭非必要端口与服务。", "- 轮换已泄露凭据，清理会话与隧道入口。");
    return lines.join("\n");
  },

  redteam_score_report(args) {
    const id = requireEngagement(args);
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));
    const points = db.prepare("SELECT * FROM score_point WHERE engagement_id = ?").all(id);
    const hits = db.prepare("SELECT * FROM score_hit WHERE engagement_id = ? ORDER BY id DESC LIMIT ?").all(id, limit);
    const total = hits.reduce((sum, hit) => sum + (hit.points ?? 0), 0);
    if (!args.markdown) return json({ ok: true, total_points: total, points, hits });
    const lines = ["# 得分报告", "", `总分：${total}`, "", "## 得分点", ""];
    for (const point of points) {
      const pointHits = hits.filter((hit) => hit.point_id === point.id);
      const pointTotal = pointHits.reduce((sum, hit) => sum + (hit.points ?? 0), 0);
      lines.push(`- ${point.code ?? ""} ${point.name}：${pointTotal} 分（${pointHits.length} 次命中）`);
    }
    lines.push("", "## 命中明细", "");
    for (const hit of hits) {
      lines.push(`- ${hit.target ?? "(无目标)"} ${hit.points ?? 0} 分 ${hit.evidence ? `— ${hit.evidence}` : ""}`);
    }
    return lines.join("\n");
  },

  redteam_score_point_save(args) {
    const id = requireEngagement(args);
    if (args.id) {
      db.prepare(
        "UPDATE score_point SET name = ?, code = ?, category = ?, points = ?, description = ?, enabled = ?, updated_at = ? WHERE engagement_id = ? AND id = ?",
      ).run(
        args.name ?? null,
        args.code ?? null,
        args.category ?? null,
        args.points ?? 0,
        args.description ?? null,
        args.enabled === false ? 0 : 1,
        now(),
        id,
        Number(args.id),
      );
      return json({ ok: true, point_id: Number(args.id) });
    }
    if (!args.name) throw new Error("name is required");
    db.prepare(
      "INSERT INTO score_point (engagement_id, code, name, category, points, description, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      args.code ?? null,
      args.name,
      args.category ?? null,
      args.points ?? 0,
      args.description ?? null,
      args.enabled === false ? 0 : 1,
      now(),
      now(),
    );
    return json({ ok: true, point_id: Number(db.prepare("SELECT id FROM score_point WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id) });
  },

  redteam_shot_add(args) {
    const id = requireEngagement(args);
    const root = engagementDir(id);
    let path = null;
    if (args.path) path = assertWithin(root, args.path);
    if (args.data_base64) {
      const dir = join(root, "shots");
      mkdirSync(dir, { recursive: true });
      path = path ?? join(dir, `${Date.now()}.bin`);
      writeFileSync(path, Buffer.from(args.data_base64, "base64"));
    }
    db.prepare(
      `INSERT INTO shot (engagement_id, path, data_base64, label, kind, point_code, hit_id, asset_id, target, note, source_ref, captured_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      path,
      args.data_base64 ?? null,
      args.label ?? null,
      args.kind ?? null,
      args.point_code ?? null,
      args.hit_id ?? null,
      args.asset_id ?? null,
      args.target ?? null,
      args.note ?? null,
      args.source_ref ?? null,
      args.captured_at ?? now(),
      now(),
    );
    return json({ ok: true, id: Number(db.prepare("SELECT id FROM shot WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id), path });
  },

  redteam_shot_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.point_code) {
      where.push("point_code = ?");
      params.push(args.point_code);
    }
    if (args.hit_id) {
      where.push("hit_id = ?");
      params.push(Number(args.hit_id));
    }
    if (args.asset_id) {
      where.push("asset_id = ?");
      params.push(Number(args.asset_id));
    }
    return json({ ok: true, shots: db.prepare(`SELECT * FROM shot WHERE ${where.join(" AND ")} ORDER BY id DESC`).all(...params) });
  },

  redteam_shot_delete(args) {
    const id = requireEngagement(args);
    db.prepare("DELETE FROM shot WHERE engagement_id = ? AND id = ?").run(id, Number(args.id));
    return json({ ok: true });
  },

  redteam_evidence_record(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO evidence (engagement_id, operation, parameters, result, confidence, authority, limitations, supporting_ev_ids, source_agent, raw_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?)`,
    ).run(
      id,
      args.operation,
      args.parameters ?? null,
      args.result ?? null,
      args.confidence ?? "claimed",
      args.authority ?? null,
      args.limitations ?? null,
      args.supporting_ev_ids ?? null,
      args.source_agent ?? null,
      args.raw_ref ?? null,
      now(),
      now(),
    );
    return json({ ok: true, id: Number(db.prepare("SELECT id FROM evidence WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id) });
  },

  redteam_evidence_verify(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO evidence (engagement_id, operation, parameters, result, confidence, authority, limitations, supporting_ev_ids, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)`,
    ).run(
      id,
      args.operation ?? "verify",
      args.parameters ?? null,
      args.result ?? null,
      args.confidence ?? "verified",
      args.authority ?? null,
      args.limitations ?? null,
      args.supporting_ev_ids ?? null,
      now(),
      now(),
    );
    return json({ ok: true, id: Number(db.prepare("SELECT id FROM evidence WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id) });
  },

  redteam_evidence_upgrade(args) {
    const id = requireEngagement(args);
    const claimedId = Number(args.claimed_ev_id);
    const current = db.prepare("SELECT * FROM evidence WHERE engagement_id = ? AND id = ?").get(id, claimedId);
    if (!current) throw new Error(`evidence ${claimedId} not found`);
    db.prepare(
      "UPDATE evidence SET status = 'verified', confidence = 'verified', verified_result = ?, verified_by = ?, updated_at = ? WHERE id = ?",
    ).run(args.verified_result ?? current.result, args.verified_by ?? null, now(), current.id);
    return json({ ok: true, evidence_id: current.id });
  },

  redteam_evidence_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.operation) {
      where.push("operation = ?");
      params.push(args.operation);
    }
    if (args.confidence) {
      where.push("confidence = ?");
      params.push(args.confidence);
    }
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));
    const offset = Math.max(0, Number(args.offset ?? 0));
    const rows = db
      .prepare(`SELECT * FROM evidence WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return json({ ok: true, total: rows.length, evidence: rows });
  },

  redteam_unverified_count(args) {
    const id = requireEngagement(args);
    const evidence = db
      .prepare("SELECT COUNT(*) AS n FROM evidence WHERE engagement_id = ? AND status != 'verified'")
      .get(id);
    const vulns = db
      .prepare("SELECT COUNT(*) AS n FROM vuln WHERE engagement_id = ? AND status IN ('suspected','claimed','inferred')")
      .get(id);
    const unknowns = db
      .prepare("SELECT COUNT(*) AS n FROM unknown WHERE engagement_id = ? AND status = 'open'")
      .get(id);
    const total = Number(evidence.n) + Number(vulns.n);
    return json({
      ok: true,
      engagement: id,
      unverified_evidence: Number(evidence.n),
      unverified_vulns: Number(vulns.n),
      open_unknowns: Number(unknowns.n),
      total,
      note: total > 0 ? "汇报时必须提醒还有未核实条数。" : "全部已核实。",
    });
  },

  redteam_unknown_record(args) {
    const id = requireEngagement(args);
    db.prepare(
      `INSERT INTO unknown (engagement_id, question, severity, domain, recommended_probe, supporting_ev_ids, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(
      id,
      args.question,
      args.severity ?? null,
      args.domain ?? null,
      args.recommended_probe ?? null,
      args.supporting_ev_ids ?? null,
      now(),
      now(),
    );
    return json({ ok: true, id: Number(db.prepare("SELECT id FROM unknown WHERE engagement_id = ? ORDER BY id DESC LIMIT 1").get(id).id) });
  },

  redteam_unknown_list(args) {
    const id = requireEngagement(args);
    const where = ["engagement_id = ?"];
    const params = [id];
    if (args.status) {
      where.push("status = ?");
      params.push(args.status);
    }
    if (args.severity) {
      where.push("severity = ?");
      params.push(args.severity);
    }
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));
    return json({ ok: true, unknowns: db.prepare(`SELECT * FROM unknown WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...params, limit) });
  },

  redteam_unknown_resolve(args) {
    const id = requireEngagement(args);
    db.prepare(
      "UPDATE unknown SET status = 'resolved', disposition = ?, resolution = ?, updated_at = ? WHERE engagement_id = ? AND id = ?",
    ).run(args.disposition ?? "resolved", args.resolution ?? null, now(), id, Number(args.unk_id));
    return json({ ok: true });
  },

  redteam_poc_list(args) {
    const where = [];
    const params = [];
    if (args.kind) {
      where.push("kind = ?");
      params.push(args.kind);
    }
    if (args.verified) where.push("verified = 1");
    const sql = where.length ? `SELECT * FROM poc WHERE ${where.join(" AND ")} ORDER BY id DESC` : "SELECT * FROM poc ORDER BY id DESC";
    const rows = db.prepare(sql).all(...params);
    return json({ ok: true, total: rows.length, pocs: rows });
  },

  redteam_poc_update(args) {
    const current = resolvePoc(args);
    db.prepare(
      "UPDATE poc SET content = ?, verified = ?, verified_note = ?, updated_at = ? WHERE id = ?",
    ).run(
      args.patch ?? current.content,
      args.verified === undefined ? current.verified : args.verified ? 1 : 0,
      args.verified_note ?? current.verified_note,
      now(),
      current.id,
    );
    return json({ ok: true, poc: db.prepare("SELECT * FROM poc WHERE id = ?").get(current.id) });
  },

  redteam_poc_use(args) {
    const current = resolvePoc(args);
    // An engagement the caller named must resolve; writing NULL for a name
    // that matched nothing was an orphan row.
    const engagementId = args.engagement ? requireEngagement(args) : null;
    db.prepare(
      "INSERT INTO poc_use (poc_id, engagement_id, code, used_on, used_at) VALUES (?, ?, ?, ?, ?)",
    ).run(current.id, engagementId, current.cve ?? current.title, args.used_on ?? null, now());
    return json({ ok: true, poc_id: current.id, used_on: args.used_on ?? null });
  },
};

const TOOL_INDEX = new Map(TOOLS.map((tool) => [tool.name, tool]));

const missingHandlers = TOOLS.filter((tool) => typeof HANDLERS[tool.name] !== "function").map((tool) => tool.name);
if (missingHandlers.length) {
  process.stderr.write(`purge-cc-redteam: tools without handlers: ${missingHandlers.join(", ")}\n`);
  process.exit(1);
}
const orphanHandlers = Object.keys(HANDLERS).filter((name) => !TOOL_INDEX.has(name));
if (orphanHandlers.length) {
  process.stderr.write(`purge-cc-redteam: handlers without tools: ${orphanHandlers.join(", ")}\n`);
}

// Two tools on the wire: a dispatcher and a schema lookup. The 65 operations
// stay in TOOLS and HANDLERS as the registry they always were, so the names
// the skills use remain the names redteam_call takes.
const EXPOSED_TOOLS = [
  {
    name: "redteam_call",
    description:
      "调用一个 redteam 操作，返回该操作的 JSON 结果。name 是操作名（如 redteam_asset_add），args 是该操作的参数对象。拿不准操作名或参数时先调 redteam_schema。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "操作名，例如 redteam_asset_add；redteam_schema 可列出全部" },
        args: { type: "object", description: "该操作的参数对象（见 redteam_schema）" },
      },
      required: ["name"],
    },
  },
  {
    name: "redteam_schema",
    description:
      "不带 name 时列出全部 redteam 操作名与一句话说明；带 name 时返回该操作的 description 与 inputSchema。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "操作名；省略则列出全部" },
      },
    },
  },
];

function describeOperation(name) {
  if (name === undefined || name === null || name === "") {
    return TOOLS.map((tool) => `${tool.name} — ${tool.description}`).join("\n");
  }
  const tool = TOOL_INDEX.get(String(name));
  if (!tool) throw new Error(`unknown tool: ${name}`);
  return JSON.stringify(
    { name: tool.name, description: tool.description, inputSchema: tool.inputSchema },
    null,
    2,
  );
}

async function callTool(name, args) {
  if (name === "redteam_schema") return describeOperation(args?.name);
  if (name === "redteam_call") {
    const operation = args?.name;
    const handler =
      typeof operation === "string" && Object.hasOwn(HANDLERS, operation) ? HANDLERS[operation] : undefined;
    if (typeof handler !== "function") throw new Error(`unknown tool: ${operation}`);
    return await handler(args?.args ?? {});
  }
  throw new Error(`unknown tool: ${name}`);
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function replyError(id, message) {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`,
  );
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "purge-cc-redteam", version: "0.4.0" },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: EXPOSED_TOOLS });
    return;
  }
  if (method === "tools/call") {
    try {
      const text = await callTool(params?.name, params?.arguments);
      writeStatus();
      reply(id, { content: [{ type: "text", text: String(text) }] });
    } catch (error) {
      reply(id, {
        content: [{ type: "text", text: `error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      });
    }
    return;
  }
  if (id !== undefined) replyError(id, `unsupported method: ${method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      try {
        void handle(JSON.parse(line));
      } catch (error) {
        process.stderr.write(`purge-cc-redteam: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    index = buffer.indexOf("\n");
  }
});

process.on("SIGTERM", () => {
  db.close();
  process.exit(0);
});
