import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "purge-cc-rt-"));
const child = spawn(process.execPath, [new URL("./redteam-store.mjs", import.meta.url).pathname], {
  env: { ...process.env, PURGE_CC_HOME: home },
  stdio: ["pipe", "pipe", "inherit"],
});

let buffer = "";
const pending = new Map();
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      const message = JSON.parse(line);
      const resolver = pending.get(message.id);
      if (resolver) {
        pending.delete(message.id);
        resolver(message);
      }
    }
    index = buffer.indexOf("\n");
  }
});

let nextId = 1;
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

const call = async (name, args) => {
  const message = await request("tools/call", { name: "redteam_call", arguments: { name, args: args ?? {} } });
  const text = message.result?.content?.[0]?.text ?? "";
  return { isError: Boolean(message.result?.isError), text };
};

const failures = [];
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
};

await request("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0" },
});

const listed = await request("tools/list", {});
const names = listed.result.tools.map((tool) => tool.name);
console.log(`tools: ${names.length}`);
check("exposes at most five tools", names.length > 0 && names.length <= 5, `${names.length}`);
check(
  "exposes the dispatcher and the schema lookup",
  names.includes("redteam_call") && names.includes("redteam_schema"),
  names.join(", "),
);

const catalog = await request("tools/call", { name: "redteam_schema", arguments: {} });
const catalogText = catalog.result?.content?.[0]?.text ?? "";
check("schema lists every operation", (catalogText.match(/^redteam_/gm) ?? []).length === 69, catalogText.slice(0, 80));

const schema = await request("tools/call", { name: "redteam_schema", arguments: { name: "redteam_asset_add" } });
const schemaText = schema.result?.content?.[0]?.text ?? "";
check(
  "schema returns one operation's inputSchema",
  schemaText.includes('"inputSchema"') && schemaText.includes('"ip"'),
  schemaText.slice(0, 120),
);

const open = await call("redteam_engagement_open", { target: "测试单位", scope: ["10.0.0.0/24"] });
check("engagement_open works", open.text.includes('"ok": true'), open.text);
check("engagement_open binds the session", open.text.includes('"bound"'), open.text);

const bound = await call("redteam_asset_query", {});
check("a bound session resolves the engagement without an argument", bound.text.includes('"ok": true'), bound.text);

const add = await call("redteam_asset_add", {
  engagement: "测试单位",
  ip: "10.0.0.5",
  state: "alive",
  primary_name: "web.example.com",
  provenance: "active",
  tool: "httpx",
  names: ["web.example.com"],
  ports: [{ port: 443, proto: "tcp", state: "open", title: "Example", service: "https" }],
});
check("asset_add stores the asset", add.text.includes("10.0.0.5"), add.text);

const upsert = await call("redteam_asset_upsert", {
  engagement: "测试单位",
  ip: "10.0.0.5",
  state: "alive",
  ports: [{ port: 8080, proto: "tcp", state: "open" }],
});
check("asset_upsert adds a port", upsert.text.includes("ok"), upsert.text);

const query = await call("redteam_asset_query", { engagement: "测试单位" });
check("asset_query returns the asset", query.text.includes("10.0.0.5"), query.text);

const byPort = await call("redteam_asset_query", { engagement: "测试单位", port: 8080 });
check("asset_query filters by port", byPort.text.includes("10.0.0.5"), byPort.text);

const wildcard = await call("redteam_asset_query", { engagement: "测试单位", q: "%" });
check("a percent sign is not a LIKE wildcard", wildcard.text.includes('"total": 0'), wildcard.text);

const underscore = await call("redteam_asset_query", { engagement: "测试单位", q: "_" });
check("an underscore is not a LIKE wildcard", underscore.text.includes('"total": 0'), underscore.text);

const stats = await call("redteam_asset_stats", { engagement: "测试单位" });
check("asset_stats counts assets", stats.text.includes('"total": 1'), stats.text);

const assess = await call("redteam_asset_assess", {
  engagement: "测试单位",
  ip: "10.0.0.5",
  priority: "high",
  potential: "后台管理入口",
  reason: "有登录页",
});
check("asset_assess writes priority", assess.text.includes("ok"), assess.text);

const assessed = await call("redteam_asset_query", { engagement: "测试单位", scope: "assessed" });
check("assessed scope filters", assessed.text.includes("10.0.0.5"), assessed.text);

const ghost = await call("redteam_asset_add", { engagement: "9999", ip: "10.9.9.9" });
check("an unknown engagement id is refused", ghost.isError && ghost.text.includes("not found"), ghost.text);

const dbMode = statSync(join(home, "redteam", "redteam.db")).mode & 0o777;
check("the store file is owner-only", dbMode === 0o600, `mode ${dbMode.toString(8)}`);
const dirMode = statSync(join(home, "redteam")).mode & 0o777;
check("the store directory is owner-only", dirMode === 0o700, `mode ${dirMode.toString(8)}`);

const test = await call("redteam_asset_test", {
  engagement: "测试单位",
  ip: "10.0.0.5",
  status: "tested",
  test: "弱口令可登录",
});
check("asset_test records the result", test.text.includes("ok"), test.text);

const get = await call("redteam_asset_get", { engagement: "测试单位", id: 1 });
check("asset_get returns ports and vulns", get.text.includes('"ports"'), get.text);

const vuln = await call("redteam_vuln_add", {
  engagement: "测试单位",
  asset_id: 1,
  title: "弱口令",
  severity: "high",
  status: "confirmed",
  cve: "CVE-2021-0001",
});
check("vuln_add works", vuln.text.includes("ok"), vuln.text);

const vulns = await call("redteam_vuln_query", { engagement: "测试单位", severity: "high" });
check("vuln_query filters by severity", vulns.text.includes("弱口令"), vulns.text);

const vulnUpdate = await call("redteam_vuln_update", {
  engagement: "测试单位",
  id: 1,
  status: "exploited",
  gained: "root",
});
check("vuln_update works", vulnUpdate.text.includes("exploited"), vulnUpdate.text);

const cred = await call("redteam_credential_add", {
  engagement: "测试单位",
  host: "10.0.0.5",
  username: "admin",
  secret_type: "password",
  secret_value: "hunter2",
});
check("credential_add works", cred.text.includes("ok"), cred.text);

const credList = await call("redteam_credential_list", { engagement: "测试单位" });
check("credential_list masks the secret", credList.text.includes("[stored]") && !credList.text.includes("hunter2"), credList.text);

const shell = await call("redteam_webshell_add", {
  engagement: "测试单位",
  url: "http://127.0.0.1:1/never-listening.php",
  shell_type: "php",
  pass_key: "abc",
});
check("webshell_add works", shell.text.includes("ok"), shell.text);

const shells = await call("redteam_webshell_list", { engagement: "测试单位" });
check("webshell_list returns it", shells.text.includes("never-listening.php"), shells.text);

const tunnel = await call("redteam_tunnel_add", {
  engagement: "测试单位",
  kind: "socks5",
  listen: "127.0.0.1:1",
  reach: "10.0.0.0/24",
});
check("tunnel_add works", tunnel.text.includes("ok"), tunnel.text);

const check1 = await call("redteam_session_check", { engagement: "测试单位", timeoutMs: 300 });
check("session_check probes and reports dead", check1.text.includes('"alive": false') || check1.text.includes("dead"), check1.text);

const chain = await call("redteam_chain_add", {
  engagement: "测试单位",
  stage: "exploit",
  title: "用弱口令登录后台",
  detail: "admin/admin",
});
check("chain_add works", chain.text.includes("ok"), chain.text);

const chainView = await call("redteam_attack_chain", { engagement: "测试单位" });
check("attack_chain groups by stage", chainView.text.includes("exploit"), chainView.text);

const evidence = await call("redteam_http_evidence_add", {
  engagement: "测试单位",
  vuln_id: 1,
  label: "login",
  method: "POST",
  url: "http://10.0.0.5/login",
  status: 302,
});
check("http_evidence_add works", evidence.text.includes("ok"), evidence.text);

const file = await call("redteam_attack_file_add", {
  engagement: "测试单位",
  target: "10.0.0.5",
  name: "login.sh",
  kind: "script",
  evidence: "admin/admin 登录成功并返回后台首页",
  content: "#!/bin/sh\necho hi\n",
});
check("attack_file_add writes the file", file.text.includes("login.sh"), file.text);
check("attack_file_add keeps the file inside the engagement directory", !file.text.includes("/tmp/"), file.text);

const escape = await call("redteam_attack_file_add", {
  engagement: "测试单位",
  target: "10.0.0.5",
  name: "escape.sh",
  kind: "script",
  evidence: "test",
  path: "/tmp/purge-cc-escape-test.sh",
});
check("attack_file_add refuses a source path outside the engagement directory", escape.isError && escape.text.includes("outside the engagement directory"), escape.text);

const noEvidence = await call("redteam_attack_file_add", {
  engagement: "测试单位",
  target: "10.0.0.5",
  name: "no-evidence.sh",
  kind: "script",
  content: "x",
});
check("attack_file_add requires evidence", noEvidence.isError && noEvidence.text.includes("evidence required"), noEvidence.text);

const score = await call("redteam_score_hit", {
  engagement: "测试单位",
  code: "WEAK_PWD",
  point_name: "弱口令",
  points: 10,
  target: "10.0.0.5",
});
check("score_hit works", score.text.includes("ok"), score.text);

const scoreList = await call("redteam_score_list", { engagement: "测试单位" });
check("score_list totals points", scoreList.text.includes("total_points"), scoreList.text);

const poc = await call("redteam_poc_add", {
  title: "CVE-2021-0001 EXP",
  cve: "CVE-2021-0001",
  kind: "exp",
  language: "python",
  content: "print('pwn')",
});
check("poc_add works", poc.text.includes("ok"), poc.text);

const pocSearch = await call("redteam_poc_search", { engagement: "测试单位", cve: "CVE-2021-0001" });
check("poc_search finds it", pocSearch.text.includes("CVE-2021-0001"), pocSearch.text);

const pocGet = await call("redteam_poc_get", { id: 1 });
check("poc_get returns the content", pocGet.text.includes("print('pwn')"), pocGet.text);

const web = await call("redteam_web_list", { engagement: "测试单位" });
check("web_list returns web assets", web.text.includes("web.example.com") || web.text.includes("10.0.0.5"), web.text);

const link = await call("redteam_asset_link", {
  engagement: "测试单位",
  src_kind: "asset",
  src_id: "1",
  dst_kind: "vuln",
  dst_id: "1",
  relation: "exploits",
});
check("asset_link works", link.text.includes("ok"), link.text);

const slots = await call("redteam_agent_slot", { engagement: "测试单位", action: "open", label: "recon" });
check("agent_slot opens", slots.text.includes('"ok": true'), slots.text);

const preflight = await call("redteam_preflight", {});
check("preflight reports missing tooling", preflight.text.includes("missing") || preflight.text.includes("broken"), preflight.text);

mkdirSync(join(home, "redteam"), { recursive: true });
writeFileSync(join(home, "redteam", ".setup-complete"), "");
const marked = await call("redteam_preflight", {});
check(
  "the setup marker ends first-run",
  marked.text.includes('"first_run": false') && marked.text.includes('"exists": true'),
  marked.text,
);

const sessions = await call("redteam_sessions", { engagement: "测试单位" });
check("sessions overview returns all sections", sessions.text.includes("webshells") && sessions.text.includes("tunnels"), sessions.text);

const bind = await call("redteam_session_bind", { engagement: "测试单位" });
check("session_bind binds the engagement", bind.text.includes('"ok": true'), bind.text);

const boundQuery = await call("redteam_asset_query", {});
check("bound engagement resolves without an argument", boundQuery.text.includes("10.0.0.5"), boundQuery.text);

const unbind = await call("redteam_session_bind", { action: "clear" });
check("session_bind clear unbinds", unbind.text.includes('"ok": true'), unbind.text);

const unbound = await call("redteam_asset_query", {});
check(
  "an unbound session fails with a clear error",
  unbound.isError && unbound.text.includes("no engagement bound"),
  unbound.text,
);

const roles = await call("redteam_roles", {});
check("roles lists every role", ["plan", "recon", "assess", "vuln-scan", "exploit", "internal"].every((r) => roles.text.includes(r)), roles.text);

const rolePrompt = await call("redteam_role_prompt", { role: "recon" });
check("role_prompt returns the bundled prompt", rolePrompt.text.includes("信息收集"), rolePrompt.text);

const roleReset = await call("redteam_role_prompt_reset", { role: "recon" });
check("role_prompt_reset works", roleReset.text.includes('"ok": true'), roleReset.text);

const graph = await call("redteam_asset_graph", { engagement: "测试单位" });
check("asset_graph returns nodes and edges", graph.text.includes('"nodes"') && graph.text.includes('"edges"'), graph.text);

const attackPath = await call("redteam_attack_path", { engagement: "测试单位" });
check("attack_path runs", attackPath.text.includes('"ok": true'), attackPath.text);

const timeline = await call("redteam_asset_timeline", { engagement: "测试单位" });
check("asset_timeline returns events", timeline.text.includes("asset.discovered"), timeline.text);

const domainIndex = await call("redteam_domain_index", { engagement: "测试单位" });
check("domain_index groups by domain", domainIndex.text.includes("web.example.com"), domainIndex.text);

const chainRead = await call("redteam_chain", { engagement: "测试单位" });
check("chain reads the attack chain", chainRead.text.includes("用弱口令登录后台"), chainRead.text);

const fileList = await call("redteam_attack_file_list", { engagement: "测试单位" });
check("attack_file_list lists files", fileList.text.includes("login.sh"), fileList.text);

const reportTargets = await call("redteam_report_targets", { engagement: "测试单位" });
check("report_targets summarizes by target", reportTargets.text.includes('"targets"'), reportTargets.text);

const report = await call("redteam_report", { engagement: "测试单位" });
check("report renders markdown", report.text.includes("# 成果报告"), report.text);

const pointSave = await call("redteam_score_point_save", {
  engagement: "测试单位",
  name: "高危漏洞",
  code: "HIGH_VULN",
  points: 50,
});
check("score_point_save works", pointSave.text.includes('"ok": true'), pointSave.text);

const scoreReport = await call("redteam_score_report", { engagement: "测试单位", markdown: true });
check("score_report renders markdown", scoreReport.text.includes("# 得分报告"), scoreReport.text);

const shot = await call("redteam_shot_add", {
  engagement: "测试单位",
  label: "login",
  kind: "screenshot",
  data_base64: Buffer.from("fake-image").toString("base64"),
});
check("shot_add stores the evidence", shot.text.includes('"ok": true'), shot.text);

const shotList = await call("redteam_shot_list", { engagement: "测试单位" });
check("shot_list returns it", shotList.text.includes("login"), shotList.text);

const shotDelete = await call("redteam_shot_delete", { engagement: "测试单位", id: 1 });
check("shot_delete works", shotDelete.text.includes('"ok": true'), shotDelete.text);

const evidenceRecord = await call("redteam_evidence_record", {
  engagement: "测试单位",
  operation: "port-scan",
  result: "8080 open",
  confidence: "claimed",
});
check("evidence_record works", evidenceRecord.text.includes('"ok": true'), evidence.text);

const evidenceList = await call("redteam_evidence_list", { engagement: "测试单位" });
check("evidence_list returns it", evidenceList.text.includes("port-scan"), evidenceList.text);

const upgrade = await call("redteam_evidence_upgrade", {
  engagement: "测试单位",
  claimed_ev_id: 1,
  verified_result: "8080 open (re-checked)",
});
check("evidence_upgrade verifies it", upgrade.text.includes('"ok": true'), upgrade.text);

const unverified = await call("redteam_unverified_count", { engagement: "测试单位" });
check("unverified_count reports a total", unverified.text.includes('"total"'), unverified.text);

const unknown = await call("redteam_unknown_record", {
  engagement: "测试单位",
  question: "8080 后面是什么服务？",
  severity: "medium",
});
check("unknown_record works", unknown.text.includes('"ok": true'), unknown.text);

const unknownList = await call("redteam_unknown_list", { engagement: "测试单位" });
check("unknown_list returns it", unknownList.text.includes("8080 后面是什么服务"), unknownList.text);

const unknownResolve = await call("redteam_unknown_resolve", {
  engagement: "测试单位",
  unk_id: 1,
  disposition: "resolved",
  resolution: "tomcat",
});
check("unknown_resolve works", unknownResolve.text.includes('"ok": true'), unknownResolve.text);

const pocList = await call("redteam_poc_list", {});
check("poc_list returns the poc", pocList.text.includes("CVE-2021-0001"), pocList.text);

const pocUpdate = await call("redteam_poc_update", { id: 1, patch: "print('patched')", verified: true });
check("poc_update applies the patch", pocUpdate.text.includes("print('patched')"), pocUpdate.text);

const pocUse = await call("redteam_poc_use", { id: 1, used_on: "10.0.0.5" });
check("poc_use records the use", pocUse.text.includes('"ok": true'), pocUse.text);

const pocUseGhost = await call("redteam_poc_use", { id: 1, engagement: "no-such-target" });
check(
  "poc_use refuses an engagement name that resolves to nothing",
  pocUseGhost.isError && pocUseGhost.text.includes("no engagement bound"),
  pocUseGhost.text,
);

// Engagement archive: upstream ships this as a panel action, the port exposes
// it on the MCP surface.
const targetId = JSON.parse(open.text).engagement.id;

const listBefore = await call("redteam_engagement_list", {});
check("engagement_list shows the active target", listBefore.text.includes("测试单位"), listBefore.text);

await call("redteam_session_bind", { engagement: "测试单位" });

const archiveWhileBound = await call("redteam_engagement_archive", { engagement: "测试单位" });
check(
  "archiving a target this session still holds is refused",
  archiveWhileBound.isError && archiveWhileBound.text.includes("still bound"),
  archiveWhileBound.text,
);

await call("redteam_session_bind", { action: "clear" });

const archived = await call("redteam_engagement_archive", { engagement: "测试单位" });
check("archive works once the binding is cleared", archived.text.includes('"ok": true'), archived.text);
const token = archived.isError ? "" : (JSON.parse(archived.text).archived?.token ?? "");
check("archive hands back a token", token.length > 0, archived.text);

const listAfter = await call("redteam_engagement_list", {});
const afterState = listAfter.isError ? { engagements: [] } : JSON.parse(listAfter.text);
check(
  "the archived target leaves the active list",
  !afterState.engagements.some((one) => one.name === "测试单位"),
  listAfter.text,
);
check("the archived target shows up in the archive list", listAfter.text.includes(token), listAfter.text);

const writeArchived = await call("redteam_asset_query", { engagement: String(targetId) });
check(
  "an archived target cannot be written to",
  writeArchived.isError && writeArchived.text.includes("archived"),
  writeArchived.text,
);

const reopened = await call("redteam_engagement_open", { target: "测试单位" });
check("the name can be reused after archiving", reopened.text.includes('"ok": true'), reopened.text);
const secondId = reopened.isError ? -1 : JSON.parse(reopened.text).engagement.id;
check("the reopened target is a new one", secondId !== targetId, reopened.text);
check("the reopened target says an archived one shares the name", reopened.text.includes("archived_note"), reopened.text);

const restoreClash = await call("redteam_engagement_restore", { token });
check(
  "restore refuses to overwrite an active target",
  restoreClash.isError && restoreClash.text.includes("never overwrites"),
  restoreClash.text,
);

await call("redteam_session_bind", { action: "clear" });

const stale = await call("redteam_engagement_archive", {
  engagement: String(secondId),
  created_at: "1999-01-01T00:00:00.000Z",
});
check(
  "archive refuses a target that changed since it was listed",
  stale.isError && stale.text.includes("target changed"),
  stale.text,
);

const secondAsset = await call("redteam_asset_add", { engagement: String(secondId), ip: "10.0.0.9", state: "alive" });
check("the reopened target accepts data", secondAsset.text.includes('"ok": true'), secondAsset.text);

const archivedSecond = await call("redteam_engagement_archive", { engagement: String(secondId) });
const secondToken = archivedSecond.isError ? "" : (JSON.parse(archivedSecond.text).archived?.token ?? "");
check("the second target archives too", secondToken.length > 0, archivedSecond.text);

const restored = await call("redteam_engagement_restore", { token });
check(
  "restore brings the first target back",
  restored.text.includes('"ok": true') && restored.text.includes(String(targetId)),
  restored.text,
);

const dataBack = await call("redteam_asset_query", { engagement: String(targetId) });
check("the restored target still has its data", dataBack.text.includes("10.0.0.5"), dataBack.text);

const wrongConfirm = await call("redteam_engagement_delete", { token: secondToken, confirm_name: "wrong" });
check(
  "delete refuses a mismatched confirmation name",
  wrongConfirm.isError && wrongConfirm.text.includes("confirmation name does not match"),
  wrongConfirm.text,
);

const deleted = await call("redteam_engagement_delete", { token: secondToken, confirm_name: "测试单位" });
check("delete removes the archived target", deleted.text.includes('"ok": true'), deleted.text);

const gone = await call("redteam_asset_query", { engagement: String(secondId) });
check("the deleted target's data is gone", !gone.text.includes("10.0.0.9"), gone.text);

const inherited = await call("toString", {});
check("dispatch rejects an inherited property name", inherited.isError && inherited.text.includes("unknown tool"), inherited.text);

child.stdin.end();
await new Promise((resolve) => child.on("exit", resolve));

console.log(failures.length ? `\n${failures.length} failing: ${failures.join(", ")}` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
