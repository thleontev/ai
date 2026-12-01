// Documentation contract checks for the SEO Research Skill.
// These preserve the documented behavior for:
// Search sort_by contract, Wordstat empty-shape semantics, and the optional Local SEO scenario.
import {existsSync, readFileSync, readdirSync, statSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = relative => readFileSync(path.join(ROOT, relative), "utf8");
const failures = [];

function requireText(file, patterns) {
  const text = read(file);
  for (const [label, pattern] of patterns) {
    if (!pattern.test(text)) failures.push(`${file}: missing ${label}`);
  }
}

requireText(".opencode/skills/seo-research/SKILL.md", [
  ["link to local SEO scenario", /local-seo\.md/],
  ["sort_by contract", /sort_by: relevance/],
  ["INVALID_RESPONSE is not zero", /не считается нулём/],
]);

requireText(".opencode/skills/seo-research/references/workflow.md", [
  ["sort_by relevance in tool table", /sort_by: relevance/],
  ["first-call parameter check", /Первый вызов серии запускай отдельно/],
  ["region slice vs geo modifier section", /## География спроса/],
  ["missing data section", /## Отсутствующие данные и ответы Wordstat/],
  ["site check before recommendations", /## Перед рекомендациями/],
  ["adaptive budget section", /## Адаптивный бюджет/],
]);

requireText(".opencode/skills/seo-research/references/local-seo.md", [
  ["optional scenario rule", /Не применяй, если/],
  ["no mass city pages", /Не создавай сетку однотипных городских страниц/],
  ["region slice vs modifier", /Региональный срез/],
  ["no invented economics", /не повод придумать число/],
]);

requireText(".opencode/skills/seo-research/references/report-template.md", [
  ["local market block", /Матрица рынков/],
  ["explicit N\/A rule", /N\/A, не 0/],
]);

requireText("mcp/yandex-analytics/README.md", [
  ["sort_by enum", /sort_by.*relevance/],
  ["INVALID_RESPONSE note", /INVALID_RESPONSE/],
  ["429 diagnostics", /Диагностика HTTP 429/],
]);

requireText("docs/USER_GUIDE.md", [
  ["INVALID_RESPONSE troubleshooting", /INVALID_RESPONSE/],
  ["sort_by troubleshooting", /invalid sort_by/],
]);

function checkRelativeLinks(directory) {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    if (entry.isDirectory()) {
      if ([".git", ".release-prep", "data", "node_modules", "reports", "research", "seo-research-runs", "tmp"].includes(entry.name)) continue;
      checkRelativeLinks(path.join(directory, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const file = path.join(directory, entry.name);
    const prose = readFileSync(file, "utf8").replace(/^ *\x60{3,}.*$[\s\S]*?^ *\x60{3,}.*$/gm, "");
    for (const [, href] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[\w+.-]+:|^\/\//.test(href)) continue;
      const [relative, anchor] = decodeURI(href).split("#", 2);
      const target = relative ? path.resolve(directory, relative) : file;
      if (!target.startsWith(ROOT + path.sep) || !existsSync(target)) {
        failures.push(path.relative(ROOT, file) + ": broken local link " + href);
      } else if (anchor && statSync(target).isFile() && target.endsWith(".md")) {
        const headings = readFileSync(target, "utf8").matchAll(/^#{1,6}\s+(.+)\s*$/gm);
        const anchors = [...headings].map(([, heading]) =>
          heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-"));
        if (!anchors.includes(anchor)) failures.push(path.relative(ROOT, file) + ": missing anchor " + href);
      }
    }
  }
}

checkRelativeLinks(ROOT);
for (const example of ["config/opencode.mcp.example.jsonc", "examples/follow-up.json",
  ".opencode/skills/seo-research/references/run-manifest.json"]) {
  JSON.parse(read(example));
}

if (failures.length) {
  console.error("Documentation contract check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log("Documentation contract check passed.");
