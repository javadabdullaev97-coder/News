#!/usr/bin/env node
// Планёрка как программа.
//
// ЗАЧЕМ. До декабря 2026 планёрка была часовой сессией Claude Code на
// дорогой модели, а корреспондент, фактчекер, редактор, бильд и переводчик —
// её субагентами. Каждый делал 20–40 шагов и на каждом заново перечитывал
// весь накопленный контекст. За 17–21 августа это 264 прогона, 325 тем
// в работе и 196 выпущенных: 40% работы впустую, а недельный лимит подписки
// сгорал за два дня.
//
// Теперь порядок работы задаёт код, а модель вызывается один раз на задачу:
//
//   отбор         Haiku, один вызов на всю пачку инбокса
//   первоисточник код: скачать, вынуть текст, проверить право на ссылку
//   отсев         код: нет первоисточника — тема отсеяна до первого токена
//   текст         Sonnet, один вызов
//   сверка цитат  код: каждая цитата ищется в тексте источника дословно
//   фактчек       Sonnet, один вызов, строгий JSON
//   правка        Sonnet, один вызов
//   SEO           Haiku
//   картинка      код: og:image первоисточника или фототека
//   переводы      узбекский — Sonnet, английский — Haiku
//
// Каждый вызов пишет расход в журнал, суточный бюджет проверяется до вызова
// (lib/llm.mjs, config/newsroom-pipeline.json).
//
// Использование:
//   node scripts/newsroom.mjs --dry-run --limit=5        — пробный прогон в папку
//   node scripts/newsroom.mjs --live                     — боевой: в content/queue
//   --streams=local,world  какие потоки инбокса
//   --out=<папка>          куда класть результат пробного прогона
//   --since-hours=6        окно свежести инбокса
//
// ПУСТОЙ ПРОГОН БЕСПЛАТЕН. Новых новостей нет — программа выходит до
// первого вызова модели. Поэтому её можно запускать хоть каждые 15 минут:
// частоту ограничивает не лимит, а только то, как часто случаются новости.
// Старая планёрка так не могла — она платила за чтение спецификации даже
// тогда, когда работы не было.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BudgetExceeded, setUsageLog } from "../lib/llm.mjs";
import { classify } from "../lib/citable.mjs";
import { fetchSourceText } from "../lib/source-text.mjs";
import { readRepo } from "../lib/agent-rules.mjs";
import { chooseImage } from "../lib/newsroom/image.mjs";
import { selectTopics, findPrimary, writeDraft, factCheck, editDraft, seoMeta, translate } from "../lib/newsroom/stages.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CFG = JSON.parse(readRepo("config/newsroom-pipeline.json"));

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
};
const flag = (name) => process.argv.includes(`--${name}`);

const DRY = flag("dry-run");
const LIVE = flag("live");
if (DRY === LIVE) {
  console.error("Нужен ровно один режим: --dry-run или --live.");
  process.exit(2);
}

const LIMIT = Number(arg("limit", CFG.maxTopicsPerRun));
const STREAMS = arg("streams", "local,world,sport,tech").split(",");
const SINCE_H = Number(arg("since-hours", 6));
const RUN = new Date().toISOString().slice(0, 16);
const OUT = LIVE ? join(ROOT, "content/queue") : arg("out", join(ROOT, ".newsroom-dry", RUN.replace(/[:T]/g, "-")));
mkdirSync(OUT, { recursive: true });
// Пробный прогон считает расход в своём журнале: замеры теста не должны
// съедать суточную норму боевого выпуска. Боевой пишет в общий журнал.
const USAGE = LIVE ? join(ROOT, "content/state/llm-usage.jsonl") : join(OUT, "usage.jsonl");
if (!LIVE) setUsageLog(USAGE);
const RUN_ID = `newsroom-${RUN.replace(/[:T-]/g, "")}`;

function tashkentNow() {
  const d = new Date(Date.now() + 5 * 3_600_000).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
}
const NOW = tashkentNow();

const log = (...a) => console.error(...a);

// ─── 0. производные файлы ────────────────────────────────────────────────

for (const s of ["policy-slice.mjs --all", "build-posts-index.mjs"]) {
  const [file, ...args] = s.split(" ");
  execFileSync(process.execPath, [join(ROOT, "scripts", file), ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

// ─── 1. кандидаты ────────────────────────────────────────────────────────

const STREAM_FLAG = { local: [], world: ["--world"], sport: ["--sport"], tech: ["--tech"] };
// Сколько строк каждого потока видит отбор. Это не редакционный выбор, а
// размер промпта: после простоя инбокс выдаёт тысячи строк, а отбору нужна
// свежая верхушка ленты.
const PER_STREAM = { local: 220, world: 160, sport: 80, tech: 120 };

function normTitle(t) {
  return String(t ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 80);
}

const since = Date.now() - SINCE_H * 3_600_000;
const candidates = [];
for (const stream of STREAMS) {
  const out = execFileSync(process.execPath, [join(ROOT, "scripts/inbox-select.mjs"), ...STREAM_FLAG[stream], "--jsonl"], {
    encoding: "utf8",
    maxBuffer: 50_000_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const seen = new Set();
  const rows = out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    // Свежесть — по дате ПУБЛИКАЦИИ. Время сбора годится только когда даты
    // нет вовсе: после простоя фетчер заново приносит посты недельной
    // давности, и в первом пробном прогоне 03.12.2026 пост ЦОДД от 26 ноября
    // прошёл как сегодняшняя новость.
    .filter((r) => Date.parse(r.pubDate || r.fetchedAt || 0) >= since)
    .sort((a, b) => Date.parse(b.pubDate ?? b.fetchedAt) - Date.parse(a.pubDate ?? a.fetchedAt))
    .filter((r) => {
      const k = normTitle(r.title);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, PER_STREAM[stream])
    .map((r) => ({ ...r, stream }));
  candidates.push(...rows);
  log(`[newsroom] ${stream}: ${rows.length} кандидатов за ${SINCE_H} ч`);
}

// ─── журнал тем ──────────────────────────────────────────────────────────
//
// Бронь и отметка — тем же scripts/topic-journal.mjs, что у старой планёрки,
// поэтому inbox-select одинаково понимает обе. Отмечается не только то, что
// вышло, но и то, что отбор просмотрел и не взял, и то, что отсеялось по
// дороге: иначе каждые 15 минут модель заново читала бы те же строки и
// заново тратила на них токены.
function journal(action, slug, links) {
  if (!LIVE || !links.length) return;
  const file = join(tmpdir(), `leap-journal-${process.pid}-${Date.now()}.txt`);
  writeFileSync(file, links.join("\n"));
  try {
    execFileSync(process.execPath, [join(ROOT, "scripts/topic-journal.mjs"), action, `--slug=${slug}`, `--links-file=${file}`, `--run=${RUN_ID}`], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  } finally {
    rmSync(file, { force: true });
  }
}

if (!candidates.length) {
  log("[newsroom] новых новостей нет — выхожу, не вызвав модель");
  process.exit(0);
}

// ─── 2. отбор ────────────────────────────────────────────────────────────

const report = { run: RUN, dryRun: true, now: NOW, candidates: candidates.length, topics: [] };
let topics = [];
try {
  topics = (await selectTopics(candidates, { run: RUN })).slice(0, LIMIT);
} catch (e) {
  log(`[newsroom] отбор не удался: ${e.message}`);
  process.exit(1);
}
log(`[newsroom] отобрано тем: ${topics.length}`);

// Всё, что отбор видел и не взял, — просмотрено. Взятое бронируется.
{
  const taken = new Set(topics.flatMap((t) => t.items));
  journal("done", `evaluated-${RUN_ID}`, candidates.filter((_, i) => !taken.has(i)).map((c) => c.link));
  topics.forEach((t, i) => journal("claim", `topic-${RUN_ID}-${i}`, t.items.map((k) => candidates[k]?.link).filter(Boolean)));
}

// ─── 3. первоисточники ───────────────────────────────────────────────────

const NOISE = /(facebook\.com\/sharer|twitter\.com\/intent|x\.com\/intent|t\.me\/share|vk\.com\/share|whatsapp|telegram\.me\/share|instagram\.com|youtube\.com|mailto:)/i;
const MAX_DOCS = 4;

async function gather(items) {
  const docs = [];
  const hints = [];
  const outbound = new Set();
  const tried = new Set();

  const take = async (url) => {
    if (tried.has(url)) return;
    tried.add(url);
    const v = classify(url);
    if (v.verdict !== "source" && v.verdict !== "attributed") return;
    const r = await fetchSourceText(url);
    if (!r.error) docs.push({ ...r, verdict: v.verdict, name: v.name ?? r.title, attributionFormula: v.attributionFormula ?? null });
    else log(`   ✗ ${url}: ${r.error}`);
  };

  // Строки инбокса: первоисточник берём сразу, сигнал — читаем ради
  // исходящих ссылок. Заметка kun.uz про указ почти всегда ссылается на
  // lex.uz или канал ведомства — это и есть путь к первоисточнику, который
  // раньше корреспондент искал поиском.
  await Promise.all(
    items.map(async (it) => {
      const v = classify(it.link);
      if (v.verdict === "source" || v.verdict === "attributed") return take(it.link);
      hints.push(it);
      const r = await fetchSourceText(it.link, { maxChars: 2000 });
      const own = (() => {
        try {
          return new URL(it.link).hostname;
        } catch {
          return "";
        }
      })();
      for (const l of r.links ?? []) {
        if (NOISE.test(l)) continue;
        try {
          if (new URL(l).hostname === own) continue;
        } catch {
          continue;
        }
        if (/^https?:\/\/t\.me\/(?:s\/)?[A-Za-z0-9_]+\/?$/.test(l)) continue;
        outbound.add(l);
      }
    }),
  );
  // Второй шаг — ссылки из самих первоисточников. Пост НАПП о новом законе
  // ссылается на его текст на lex.uz; без этого шага в пробном прогоне
  // 03.12.2026 тема ушла в отказ — «закона в материалах нет», — хотя ссылка
  // на него лежала в уже скачанном посте.
  for (const d of [...docs]) for (const l of d.links ?? []) if (!NOISE.test(l)) outbound.add(l);
  const primaries = [...outbound]
    .filter((l) => !tried.has(l) && !/^https?:\/\/t\.me\/(?:s\/)?[A-Za-z0-9_]+\/?$/.test(l))
    .filter((l) => ["source", "attributed"].includes(classify(l).verdict))
    .slice(0, 6);
  await Promise.all(primaries.map(take));

  // Первоисточник важнее канала с оговоркой, длинный текст — короткого.
  docs.sort((a, b) => (a.verdict === b.verdict ? b.chars - a.chars : a.verdict === "source" ? -1 : 1));
  return { docs: docs.filter((d) => d.text.length >= 150).slice(0, MAX_DOCS), hints };
}

/**
 * Первоисточники, найденные поиском. Адрес из нашего справочника проходит
 * как обычно. Адрес вне справочника берётся, только если поиск назвал его
 * официальной публикацией организации — героя новости (сайт FIDE о матче
 * FIDE): такой источник помечается, фактчек видит пометку, а боевой режим
 * не выпустит материал на нём без владельца.
 */
async function fetchFound(found) {
  const docs = [];
  await Promise.all(
    found.slice(0, 3).map(async (f) => {
      const v = classify(f.url);
      if (v.verdict === "signal") return;
      const r = await fetchSourceText(f.url);
      if (r.error || r.text.length < 150) return log(`   ✗ ${f.url}: ${r.error ?? "мало текста"}`);
      const unlisted = v.verdict === "unknown";
      docs.push({
        ...r,
        verdict: unlisted ? "official-unlisted" : v.verdict,
        name: v.name ?? f.organization,
        attributionFormula: v.attributionFormula ?? null,
        foundBySearch: true,
      });
    }),
  );
  return docs;
}

// ─── механика ────────────────────────────────────────────────────────────

const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"“”„'’ʻʼ`]/g, "")
    .replace(/[–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

function mechanics(draft, docs) {
  const byUrl = new Map();
  for (const d of docs) {
    byUrl.set(d.url, d);
    byUrl.set(d.finalUrl, d);
  }
  const quotes = draft.claims.map((c) => {
    const d = byUrl.get(c.url);
    const q = norm(c.quote);
    return Boolean(d && q.length >= 8 && norm(d.text).includes(q));
  });
  const links = [...draft.body.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => m[1]);
  const badLinks = links.filter((l) => !byUrl.has(l));
  const badSources = draft.sources.filter((s) => !byUrl.has(s.url)).map((s) => s.url);
  const LEAKS = ["</content>", "</invoke>", "<invoke", "<function_calls>", "antml:", "<parameter"];
  const leak = LEAKS.find((m) => draft.body.includes(m));
  return { quotes, quotesFound: quotes.filter(Boolean).length, badLinks, badSources, leak: leak ?? null };
}

// ─── MDX ─────────────────────────────────────────────────────────────────

const q = (s) => JSON.stringify(String(s ?? ""));

function frontmatter(a, extra = {}) {
  const lines = [
    "---",
    `title: ${q(a.title)}`,
    `description: ${q(a.description)}`,
    `category: ${q(a.category)}`,
    `tags: ${JSON.stringify(a.tags ?? [])}`,
    `authors: ["reporter", "editor"]`,
    ...Object.entries(extra).map(([k, v]) => `${k}: ${q(v)}`),
    "sources:",
    ...a.sources.flatMap((s) => [`  - name: ${q(s.name)}`, `    url: ${q(s.url)}`]),
    "image:",
    `  url: ${a.image?.url ? q(a.image.url) : "null"}`,
    `  alt: ${a.image?.alt ? q(a.image.alt) : "null"}`,
    `  credit: ${a.image?.credit ? q(a.image.credit) : "null"}`,
    `tgScore: ${Number(a.tgScore) || 0}`,
    `broadcast: ${a.broadcast ? "true" : "false"}`,
    `urgency: ${q(a.urgency)}`,
    `queuedAt: ${q(`${NOW.date}T${NOW.time}:00+05:00`)}`,
    "---",
  ];
  return lines.join("\n");
}

function postExists(slug) {
  try {
    return execFileSync("git", ["ls-files", "content/posts"], { cwd: ROOT, encoding: "utf8", maxBuffer: 50_000_000 })
      .split("\n")
      .some((f) => f.endsWith(`/${slug}.mdx`));
  } catch {
    return false;
  }
}

// ─── 4. цепочка по теме ──────────────────────────────────────────────────

async function produce(topic, idx) {
  const t0 = Date.now();
  const items = topic.items.map((i) => candidates[i]).filter(Boolean);
  const rec = { title: topic.title, category: topic.category, urgency: topic.urgency, score: topic.score, why: topic.why, items: items.map((i) => i.link), status: null, stages: [] };
  const done = (status, extra = {}) => Object.assign(rec, { status, seconds: Math.round((Date.now() - t0) / 1000), ...extra });

  let { docs, hints } = await gather(items);
  const describe = () => docs.map((d) => ({ url: d.url, verdict: d.verdict, kind: d.kind, chars: d.chars, foundBySearch: d.foundBySearch ?? false }));
  rec.docs = describe();

  // Поиск — исключение с потолком: один раз на тему и только когда без
  // него темы нет (первоисточника в лентах не нашлось или найденный не про
  // это событие).
  let searched = false;
  const research = async () => {
    searched = true;
    const found = await findPrimary(topic, hints.length ? hints : items, { run: RUN });
    rec.stages.push("research");
    const extra = await fetchFound(found);
    rec.research = found.map((f) => f.url);
    docs = [...extra, ...docs].slice(0, MAX_DOCS);
    rec.docs = describe();
    return extra.length;
  };

  if (!docs.length && !(await research())) {
    return done("no-primary-source", { note: "первоисточник не нашёлся ни в лентах, ни поиском" });
  }

  let draft = await writeDraft({ ...topic, slugHint: `topic-${idx}` }, docs, hints, { run: RUN, now: NOW });
  rec.stages.push("write");
  if (draft.status !== "ok" && draft.declineKind === "no-support" && !searched && (await research())) {
    draft = await writeDraft({ ...topic, slugHint: `topic-${idx}` }, docs, hints, { run: RUN, now: NOW });
    rec.stages.push("write");
  }
  if (draft.status !== "ok") return done("declined-by-writer", { reason: draft.declineReason, kind: draft.declineKind });
  if (!/^[a-z0-9]+(-[a-z0-9]+){1,7}$/.test(draft.slug)) draft.slug = `topic-${RUN.slice(0, 10)}-${idx}`;
  rec.slug = draft.slug;

  const mech = mechanics(draft, docs);
  rec.mechanics = { quotes: `${mech.quotesFound}/${mech.quotes.length}`, badLinks: mech.badLinks, badSources: mech.badSources, leak: mech.leak };
  if (mech.leak) return done("leak", { note: `служебная разметка в тексте: ${mech.leak}` });

  const check = await factCheck(draft, docs, mech, { run: RUN });
  rec.stages.push("check");
  rec.check = { verdict: check.verdict, confidence: check.confidence, issues: check.issues.length };
  if (check.verdict === "reject") return done("rejected-by-factcheck", { reason: check.rejectReason, issues: check.issues });

  const edited = await editDraft(draft, check, { run: RUN });
  rec.stages.push("edit");
  if (edited.decision !== "publish") return done("killed-by-editor", { reason: edited.reason });

  // После правки ссылки обязаны остаться теми же: редактор не добавляет
  // источников, а лишняя ссылка в готовом тексте — то, что фактчек не видел.
  const mech2 = mechanics({ ...draft, body: edited.body }, docs);
  if (mech2.badLinks.length || mech2.leak) return done("edit-broke-links", { badLinks: mech2.badLinks, leak: mech2.leak });

  const article = {
    slug: draft.slug,
    title: edited.title,
    description: edited.description,
    body: edited.body.trim(),
    category: topic.category,
    urgency: topic.urgency,
    sources: draft.sources.filter((s) => !mech.badSources.includes(s.url)),
  };
  const seo = await seoMeta(article, { run: RUN });
  rec.stages.push("seo");
  Object.assign(article, { description: seo.description, tags: seo.tags, category: seo.category, broadcast: seo.broadcast, tgScore: seo.tgScore });

  // Слаг не должен затереть материал, который уже ждёт в очереди или вышел.
  if (LIVE) {
    let n = 2;
    const base = article.slug;
    while (existsSync(join(OUT, `${article.slug}.mdx`)) || postExists(article.slug)) article.slug = `${base}-${n++}`;
  }

  const img = await chooseImage({ ...article, visualSubject: draft.mainVisualSubject }, docs, {
    run: RUN,
    saveDir: LIVE ? null : OUT,
    prepare: LIVE,
    month: NOW.date.slice(0, 7),
  });
  rec.stages.push("image");
  rec.image = img;
  article.image = img.url ? { url: img.url, alt: img.alt, credit: img.credit } : null;

  writeFileSync(join(OUT, `${article.slug}.mdx`), `${frontmatter(article)}\n\n${article.body}\n`);

  for (const lang of ["uz", "en"]) {
    const tr = await translate(article, lang, { run: RUN });
    rec.stages.push(`translate-${lang}`);
    const t = {
      ...article,
      title: tr.title,
      description: tr.description,
      body: tr.body.trim(),
      tags: tr.tags,
      sources: article.sources.map((s, i) => ({ ...s, name: tr.sourceNames[i] ?? s.name })),
      image: article.image ? { ...article.image, alt: tr.imageAlt || article.image.alt } : null,
    };
    const mt = mechanics({ body: t.body, claims: [], sources: [] }, docs);
    if (mt.badLinks.length) rec[`translate-${lang}-badLinks`] = mt.badLinks;
    writeFileSync(join(OUT, `${article.slug}.${lang}.mdx`), `${frontmatter(t, { lang, translatedFrom: "ru" })}\n\n${t.body}\n`);
  }
  return done("ready", { issues: check.issues, changes: edited.changes });
}

// Простой пул: тем немного, а внешние сайты не любят залпов.
async function pool(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        try {
          out[i] = await fn(list[i], i);
        } catch (e) {
          out[i] = { title: list[i].title, status: e instanceof BudgetExceeded ? "budget-exceeded" : "error", error: e.message };
        }
        log(`[newsroom] ${out[i].status.padEnd(22)} ${list[i].title.slice(0, 80)}`);
      }
    }),
  );
  return out;
}

report.topics = await pool(topics, CFG.concurrency, produce);

// Тема закрыта при любом исходе, кроме сбоя: отклонённая и отсеянная тоже
// не должны возвращаться в отбор каждые 15 минут. Сбой и исчерпанный
// бюджет — снимаем бронь, тема вернётся следующим прогоном.
topics.forEach((t, i) => {
  const links = t.items.map((k) => candidates[k]?.link).filter(Boolean);
  const r = report.topics[i];
  const failed = !r || r.status === "error" || r.status === "budget-exceeded";
  journal(failed ? "release" : "done", r?.slug ?? `topic-${RUN_ID}-${i}`, links);
});

// ─── 5. расход ───────────────────────────────────────────────────────────

let usage = [];
try {
  usage = readFileSync(USAGE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((u) => u.run === RUN);
} catch {
  // ни одного вызова — журнала нет
}
const byStage = {};
for (const u of usage) {
  const s = (byStage[u.stage] ??= { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0, ms: 0 });
  s.calls++;
  for (const k of ["input", "cacheRead", "cacheWrite", "output", "costUsd", "ms"]) s[k] += u[k] ?? 0;
}
const ready = report.topics.filter((t) => t.status === "ready").length;
const total = usage.reduce((n, u) => n + (u.costUsd ?? 0), 0);
const tokens = usage.reduce((n, u) => n + u.input + u.cacheRead + u.cacheWrite + u.output, 0);
report.usage = { byStage, totalUsd: total, totalTokens: tokens, calls: usage.length, ready, perReadyUsd: ready ? total / ready : null, perReadyTokens: ready ? Math.round(tokens / ready) : null };
if (LIVE) {
  const line = {
    run: RUN_ID,
    at: new Date().toISOString(),
    candidates: candidates.length,
    topics: topics.length,
    ready: report.topics.filter((t) => t.status === "ready").length,
    statuses: report.topics.map((t) => t.status),
    usd: report.usage.totalUsd,
    tokens: report.usage.totalTokens,
    seconds: Math.round((Date.now() - Date.parse(RUN + ":00Z")) / 1000),
  };
  writeFileSync(join(ROOT, "content/state/newsroom-runs.jsonl"), JSON.stringify(line) + "\n", { flag: "a" });
} else {
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 2) + "\n");
}

log(`\n[newsroom] готово ${ready} из ${topics.length} тем; вызовов ${usage.length}; токенов ${tokens.toLocaleString("ru")}; по прейскуранту $${total.toFixed(3)}`);
if (ready) log(`[newsroom] на готовый материал: ${Math.round(tokens / ready).toLocaleString("ru")} токенов, $${(total / ready).toFixed(3)}`);
log(`[newsroom] результат: ${OUT}`);
