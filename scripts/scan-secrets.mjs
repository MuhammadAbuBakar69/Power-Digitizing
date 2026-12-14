import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = process.cwd();
const STAGED_ONLY = process.argv.includes("--staged");

const FORBIDDEN_FILE_PATTERNS = [
  /^\.env(?!\.example$)/i,
  /\.(pem|key|p12|pfx)$/i,
  /service-account.*\.json$/i,
];

const SECRET_RULES = [
  { name: "Resend API key", regex: /\bre_[A-Za-z0-9_]{16,}\b/ },
  { name: "Base64-encoded Resend key", regex: /\bcmVf[A-Za-z0-9+/=]{12,}\b/ },
  { name: "Stripe secret key", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "Stripe webhook secret", regex: /\bwhsec_[A-Za-z0-9]{16,}\b/ },
  { name: "AWS access key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: "Private key PEM header", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".yml",
  ".yaml",
  ".py",
  ".sh",
  ".md",
  ".txt",
  ".rules",
  ".example",
]);

const IGNORE_DIRS = new Set([
  "node_modules",
  ".next",
  ".git",
  ".tmp-tests",
  "tests",
]);

function isForbiddenTrackedFile(relPath) {
  const base = path.basename(relPath);
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(base));
}

function collectWorkingFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      out.push(...collectWorkingFiles(full));
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (
      TEXT_EXTENSIONS.has(ext) ||
      entry.name === ".env.example" ||
      entry.name === ".gitignore" ||
      entry.name === "pre-commit"
    ) {
      out.push(rel);
    }
  }
  return out;
}

function scanContent(relPath, content, findings) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of SECRET_RULES) {
      if (rule.regex.test(line)) {
        findings.push(`${relPath}:${i + 1} - ${rule.name}`);
      }
    }
    if (
      relPath === ".env.example" &&
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(line)
    ) {
      findings.push(`${relPath}:${i + 1} - Real UUID credential in .env.example`);
    }
  }
}

const findings = [];

if (STAGED_ONLY) {
  const stagedRaw = execSync("git diff --cached --name-only --diff-filter=ACM", {
    encoding: "utf8",
  });
  const stagedFiles = stagedRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const relPath of stagedFiles) {
    if (isForbiddenTrackedFile(relPath)) {
      findings.push(`${relPath}:1 - Forbidden environment/key file staged`);
      continue;
    }
    const normalized = relPath.replace(/\\/g, "/");
    if (normalized.startsWith("tests/")) continue;
    const fullPath = path.join(ROOT, relPath);
    if (!fs.existsSync(fullPath)) continue;
    const content = fs.readFileSync(fullPath, "utf8");
    scanContent(normalized, content, findings);
  }
} else {
  const trackedRaw = execSync("git ls-files", { encoding: "utf8" });
  const trackedFiles = trackedRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const relPath of trackedFiles) {
    if (isForbiddenTrackedFile(relPath)) {
      findings.push(`${relPath}:1 - Forbidden environment/key file tracked in Git`);
    }
  }

  for (const relPath of collectWorkingFiles(ROOT)) {
    const fullPath = path.join(ROOT, relPath);
    const content = fs.readFileSync(fullPath, "utf8");
    scanContent(relPath, content, findings);
  }
}

if (findings.length > 0) {
  console.error("Secret scan failed. Potential credentials detected (values redacted):");
  for (const item of findings) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

console.log(
  `Secret scan passed (${STAGED_ONLY ? "staged files" : "repository"} clean).`
);
