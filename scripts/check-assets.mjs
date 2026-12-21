// Checks the bundled upstream persona asset against the upstream build it was
// taken from. The asset ships as a whole file, so a truncated or half-edited
// copy would otherwise reach users unnoticed.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// dsh-purge Community v1.8.18 (2026-12-21): upstream's lib/asset-table.js,
// decrypted and stripped of the host wrapper.
const ASSET = join(root, "assets", "upstream-default-prompt.md");
const EXPECTED_SHA256 = "3d0fd89d569fcc1c341066c8b88adadbd72c53574de66ddcc0374d14f998d58d";

const ROLE_COUNT = 6;
const SKILL_COUNT = 23;

const problems = [];

const bytes = readFileSync(ASSET);
const text = bytes.toString("utf8");
if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) problems.push("asset has a UTF-8 BOM");
if (text.includes("\r")) problems.push("asset has CRLF line endings");
if (!text.trim()) problems.push("asset is empty");
if (Buffer.compare(Buffer.from(text, "utf8"), bytes) !== 0) problems.push("asset is not valid UTF-8");
const sha256 = createHash("sha256").update(bytes).digest("hex");
if (sha256 !== EXPECTED_SHA256) {
  problems.push(`asset sha256 ${sha256} does not match the recorded upstream build ${EXPECTED_SHA256}`);
}

const roles = readdirSync(join(root, "roles")).filter((name) => name.endsWith(".md"));
if (roles.length !== ROLE_COUNT) problems.push(`roles: expected ${ROLE_COUNT} files, found ${roles.length}`);
const skills = readdirSync(join(root, "skills")).filter((name) =>
  readdirSync(join(root, "skills", name)).includes("SKILL.md"),
);
if (skills.length !== SKILL_COUNT) problems.push(`skills: expected ${SKILL_COUNT} skills, found ${skills.length}`);

if (problems.length) {
  for (const problem of problems) process.stderr.write(`asset check: ${problem}\n`);
  process.exit(1);
}
process.stdout.write(`asset check: ok (${bytes.length} bytes, sha256 ${sha256.slice(0, 12)}, ${roles.length} roles, ${skills.length} skills)\n`);
