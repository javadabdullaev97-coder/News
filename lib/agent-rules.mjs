// Правила роли — из тех же файлов, что читали агенты. Без копий.
//
// В .claude/agents/*.md перемешаны два вида текста: правила профессии
// («ни одного H2 в новости об одном событии», «глагол атрибуции
// нейтрален») и процедура агента («открой через WebFetch», «запиши в
// .review/»). Одноразовому вызову нужны только первые: процедуру теперь
// выполняет код. Разделы берутся по заголовкам, поэтому правило, поправленное
// в файле агента, сразу действует и здесь — второй копии, которая разойдётся
// с первой, нет.
//
// Пропал заголовок — ошибка, а не тихий пропуск: молча отдать модели меньше
// правил, чем задумано, значит снять правило и никому не сказать.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function sections(agent) {
  const text = readFileSync(join(ROOT, ".claude/agents", `${agent}.md`), "utf8");
  const parts = text.split(/^(#{2,3} .+)$/m);
  const out = new Map();
  for (let i = 1; i < parts.length; i += 2) {
    out.set(parts[i].replace(/^#+\s*/, "").trim(), `${parts[i].trim()}\n${parts[i + 1].trim()}`);
  }
  return out;
}

/** Разделы агента по началу заголовка (без решёток). */
export function agentRules(agent, headings) {
  const all = sections(agent);
  const picked = [];
  for (const h of headings) {
    const key = [...all.keys()].find((k) => k.startsWith(h));
    if (!key) {
      throw new Error(`в .claude/agents/${agent}.md нет раздела «${h}» — поправь список в lib/newsroom/stages.mjs`);
    }
    picked.push(all.get(key));
  }
  return picked.join("\n\n");
}

/** Срез редполитики роли — собирается scripts/policy-slice.mjs --all. */
export function policySlice(role) {
  return readFileSync(join(ROOT, "config/generated", `policy-${role}.md`), "utf8");
}

export function readRepo(path) {
  return readFileSync(join(ROOT, path), "utf8");
}
