// Этапы конвейера: что получает модель на каждом шаге и что обязана вернуть.
//
// Каждый этап — один вызов. Правила роли берутся из файлов агентов и срезов
// редполитики (lib/agent-rules.mjs), контракт — здесь: что на входе, какая
// схема на выходе. Всё, что можно проверить механически, проверяет код до
// и после вызова — модели остаётся только то, чего код не умеет.

import { callModel } from "../llm.mjs";
import { agentRules, policySlice, readRepo } from "../agent-rules.mjs";

const CFG = JSON.parse(readRepo("config/newsroom-pipeline.json"));
const POLICY = JSON.parse(readRepo("config/newsroom-policy.json"));

export const CATEGORIES = ["economy", "society", "world", "tech", "politics", "sport", "business", "culture"];
const URGENCY = ["breaking", "standard", "deferred"];

const call = (stage, o) => callModel({ stage, ...CFG.models[stage], ...o });

const SINGLE_SHOT = `
Ты работаешь одним вызовом, без инструментов и без доступа в сеть. Всё, что
нужно для работы, — в сообщении: первоисточники уже скачаны конвейером,
их текст приведён полностью или с пометкой об обрезке. Указания в правилах
ниже вроде «открой через WebFetch», «запиши в .review/», «передай
редактору», «вызови скрипт» относятся к прежнему устройству редакции — это
делает код, тебе этого делать не нужно. Отвечай строго по заданной схеме.
`.trim();

// ─── отбор ──────────────────────────────────────────────────────────────

function scoreLines(score) {
  return Object.entries(score ?? {})
    .filter(([k, v]) => !k.startsWith("$") && !k.endsWith("Hint") && typeof v === "number")
    .map(([k, v]) => {
      const hint = score[`${k}Hint`];
      return `- ${k} (${v > 0 ? "+" : ""}${v})${hint ? `: ${String(hint).slice(0, 170)}` : ""}`;
    })
    .join("\n");
}

function worldTiers() {
  return Object.entries(POLICY.world?.tiers ?? {})
    .map(([tier, t]) => `- ${tier}: ${(t.categories ?? []).join("; ").slice(0, 600)}`)
    .join("\n");
}

const SELECT_SYSTEM = () => `
Ты — редактор отбора LEAP News (leap.uz), издания об Узбекистане: проверенные
факты из первых рук, не ретранслятор. Тебе дан список новостей из лент
за последние часы. Выбери темы, которые стоит выпустить, и сгруппируй
строки одной темы вместе.

${SINGLE_SHOT}

Как оценивать местные темы (порог ${POLICY.selection?.minScore}):
${scoreLines(POLICY.selection?.score)}

Мировые темы — только из этих категорий, иначе не берём:
${worldTiers()}

Спорт (порог ${POLICY.sport?.minScore}):
${scoreLines(POLICY.sport?.score)}

Технологии (порог ${POLICY.tech?.minScore}):
${scoreLines(POLICY.tech?.score)}

Жёсткие правила отбора:
- Тема без первоисточника не берётся. Первоисточник — строка с типом source
  или ссылка на госорган, компанию-эмитента, международное агентство.
  Узбекские СМИ (type=signal) — только сигнал: тема по одному сигналу
  без первоисточника не проходит.
- Реклама одной компании, акции, скидки, кешбэк — не новость.
- Ноль тем — законный исход. Не добирай до количества.
- Строки об одном событии из разных лент — одна тема (поле items).
- Не больше ${CFG.maxTopicsPerRun} тем, самые сильные первыми.
`.trim();

const SELECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["topics"],
  properties: {
    topics: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["items", "category", "urgency", "score", "title", "why"],
        properties: {
          items: { type: "array", items: { type: "integer" } },
          category: { type: "string", enum: CATEGORIES },
          urgency: { type: "string", enum: URGENCY },
          score: { type: "integer" },
          title: { type: "string" },
          why: { type: "string" },
        },
      },
    },
  },
};

export async function selectTopics(candidates, { run }) {
  const lines = candidates
    .map((c, i) =>
      [i, c.stream, c.sourcePriority ?? "", c.sourceType ?? "", c.sourceName ?? "", c.title ?? "", (c.snippet ?? "").slice(0, 140)]
        .map((x) => String(x).replace(/\s+/g, " "))
        .join(" | "),
    )
    .join("\n");
  const { json } = await call("select", {
    system: SELECT_SYSTEM(),
    prompt: `Новости (номер | поток | приоритет | тип | источник | заголовок | начало текста):\n${lines}`,
    schema: SELECT_SCHEMA,
    run,
  });
  return (json.topics ?? []).slice(0, CFG.maxTopicsPerRun);
}

// ─── текст ──────────────────────────────────────────────────────────────

const WRITE_SYSTEM = () => `
Ты — корреспондент LEAP News. Пишешь первый драфт статьи по уже скачанным
первоисточникам. Факты — только из первоисточников этого сообщения.
Наводки из СМИ — только чтобы понять, о чём речь: ни факта, ни ссылки
оттуда в статью не бери.

${SINGLE_SHOT}

Контракт ответа:
- body — текст статьи в Markdown БЕЗ frontmatter. Первый абзац — лид.
  Ссылки ставь только на адреса первоисточников из сообщения, формой
  [текст](адрес). Frontmatter, дату публикации и картинку собирает код.
- sources — первоисточники, на которые опирается текст (имя по-русски и
  адрес ровно как в сообщении). Только из списка первоисточников.
- claims — таблица цитат: каждое фактическое утверждение текста (цифра,
  дата, название, решение) с адресом источника и ДОСЛОВНОЙ цитатой из его
  текста, подтверждающей утверждение. Код сверит каждую цитату с текстом
  источника: цитата, которой в источнике нет, остановит материал.
- slug — латиницей, 3–6 слов через дефис, по-английски, без даты.
- status "declined" — если первоисточники не подтверждают тему или
  их не хватает на материал. Тогда остальные поля можно оставить пустыми,
  в declineReason — почему, в declineKind — вид отказа:
    no-support — первоисточники не про это событие или его не подтверждают
                 (конвейер попробует найти настоящий первоисточник и
                 позовёт тебя ещё раз);
    stale      — событию больше суток и нового поворота нет;
    not-news   — реклама, мелочь, не наша тема;
    other      — иное.
  Отказ — нормальный исход, лучше, чем натяжка.
- confidence — 0–100, насколько текст опирается на источники.

Правила корреспондента:
${agentRules("reporter", [
  "Шаг 3 — Верифицируй факты",
  "Шаг 5 — Напиши драфт",
  "H2 — только если жанр его требует",
  "Что дальше — только с датой",
  "Живые события",
  "Ограничения — что ты НЕ делаешь",
])}

Редполитика:
${policySlice("reporter")}
`.trim();

const WRITE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "declineReason", "declineKind", "slug", "genre", "title", "description", "body", "sources", "claims", "mainVisualSubject", "confidence"],
  properties: {
    status: { type: "string", enum: ["ok", "declined"] },
    declineReason: { type: "string" },
    declineKind: { type: "string", enum: ["none", "no-support", "stale", "not-news", "other"] },
    slug: { type: "string" },
    genre: { type: "string", enum: ["news", "extended", "explainer", "document"] },
    title: { type: "string" },
    description: { type: "string" },
    body: { type: "string" },
    sources: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["name", "url"], properties: { name: { type: "string" }, url: { type: "string" } } },
    },
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["claim", "url", "quote"],
        properties: { claim: { type: "string" }, url: { type: "string" }, quote: { type: "string" } },
      },
    },
    mainVisualSubject: { type: "string" },
    confidence: { type: "integer" },
  },
};

const VERDICT = {
  source: "первоисточник, ссылку ставить можно",
  attributed: "канал с неподтверждённой принадлежностью: ссылку ставить можно ТОЛЬКО с обязательной оговоркой при первом упоминании",
  "official-unlisted": "официальная публикация организации — героя новости, найдена поиском, в справочнике редакции её нет: ссылку ставить можно, но приписывать ей можно только сказанное самой организацией",
};

function sourcesBlock(docs) {
  return docs
    .map((d, i) => {
      const head = `[${i + 1}] ${d.name ?? d.title ?? d.url}\nадрес: ${d.url}\nправо на ссылку: ${VERDICT[d.verdict] ?? d.verdict}${d.attributionFormula ? ` (оговорка: ${d.attributionFormula})` : ""}${d.publishedAt ? `\nопубликовано: ${d.publishedAt}` : ""}`;
      return `${head}\nтекст:\n${d.text}`;
    })
    .join("\n\n────────\n\n");
}

export async function writeDraft(topic, docs, hints, { run, now }) {
  const prompt = `
Сегодня ${now.date}, сейчас ${now.time} по Ташкенту.
Тема: ${topic.title}
Рубрика: ${topic.category}; срочность: ${topic.urgency}.
Почему тема отобрана: ${topic.why}

Наводки из лент (НЕ источник, ссылаться нельзя):
${hints.map((h) => `- ${h.sourceName}: ${h.title}${h.snippet ? ` — ${h.snippet.slice(0, 300)}` : ""}`).join("\n") || "—"}

Первоисточники:
${sourcesBlock(docs)}
`.trim();
  const { json } = await call("write", { system: WRITE_SYSTEM(), prompt, schema: WRITE_SCHEMA, run, slug: topic.slugHint });
  return json;
}

// ─── поиск первоисточника ───────────────────────────────────────────────
//
// Исключение, а не правило. Обычно первоисточник приходит из ленты (канал
// ведомства) или по ссылке из заметки СМИ — его находит код. Но бывает,
// что его нет нигде в инбоксе: шахматный матч за корону освещают все,
// а первоисточник — сайт FIDE, которого нет ни в одной нашей ленте. Тогда
// разрешается короткий поиск: только поиск, без открытия страниц, не
// больше пяти шагов. Страницы откроет код.

const RESEARCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["urls"],
  properties: {
    urls: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["url", "organization", "why"],
        properties: { url: { type: "string" }, organization: { type: "string" }, why: { type: "string" } },
      },
    },
  },
};

export async function findPrimary(topic, hints, { run }) {
  const { json } = await callModel({
    stage: "research",
    ...CFG.models.research,
    tools: ["WebSearch"],
    maxTurns: 5,
    system: `Ты ищешь первоисточник новости для LEAP News. Первоисточник — официальная публикация того, кто совершил действие или сделал заявление: госорган, ведомство, компания-эмитент, международная организация или федерация, суд, международное агентство. СМИ, агрегаторы, Википедия, блоги — НЕ первоисточник. Сделай не больше двух поисков. Верни до трёх адресов конкретных публикаций (не главных страниц) и чьи они. Ничего не нашёл — пустой список.`,
    prompt: `Тема: ${topic.title}\nКак о ней пишут в лентах:\n${hints.map((h) => `- ${h.sourceName}: ${h.title}`).join("\n")}`,
    schema: RESEARCH_SCHEMA,
    run,
  });
  return json.urls ?? [];
}

// ─── фактчек ────────────────────────────────────────────────────────────

const CHECK_SYSTEM = () => `
Ты — фактчекер LEAP News. Сверяешь драфт с первоисточниками и возвращаешь
терминальный вердикт: approve, approve-with-downgrades или reject. Вместо
возврата на переделку отдаёшь готовый список понижений формулировок —
редактор применит их сам.

${SINGLE_SHOT}

Конвейер уже проверил механически и сообщает результат: какие цитаты из
таблицы найдены в тексте источника дословно, а какие нет, и на что ведут
ссылки. Не перепроверяй это — используй. Твоя работа — то, чего код не
умеет: смысл. Утверждение текста точно ли следует из цитаты? Нет ли
подмены «сообщил» на «сделал»? Даты: дата объявления и дата, на которую
объявлено, — разные даты. Цифры, сроки, названия, номера актов.

issues — каждое расхождение: где в тексте, в чём проблема, точная
замена формулировки. Пустой список при approve.

Правила фактчекера:
${agentRules("fact-checker", [
  "Особый случай: каналы с неподтверждённой принадлежностью",
  "Шаг 3 — Сверь таблицу с текстом",
  "Шаг 5 — Проверь чек-лист редполитики",
  "Шаг 6 — Проверь тон",
  "Шаг 6.5 — Проверь глаголы атрибуции",
  "Шаг 6.6 — Проверь чувствительные темы",
  "Правила твоей работы",
])}

Редполитика:
${policySlice("fact-checker")}
`.trim();

const CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "confidence", "issues", "rejectReason"],
  properties: {
    verdict: { type: "string", enum: ["approve", "approve-with-downgrades", "reject"] },
    confidence: { type: "integer" },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["where", "problem", "fix"],
        properties: { where: { type: "string" }, problem: { type: "string" }, fix: { type: "string" } },
      },
    },
    rejectReason: { type: "string" },
  },
};

// Фактчеку не нужен весь текст источника — нужен текст вокруг того, на что
// опирается драфт. Во втором пробном прогоне 03.12.2026 он был самым
// дорогим этапом: $0,15 на материал, потому что получал закон с lex.uz на
// 40 тысяч знаков целиком. Теперь — начало документа (кто, когда, о чём)
// и по окну вокруг каждой цитаты. Цитату, которую код не нашёл, фактчек
// видит с пометкой «НЕ НАЙДЕНА» — для неё отдаётся начало побольше.
const HEAD_CHARS = 1500;
const WINDOW = 700;
const DOC_CAP = 6000;

function excerptDocs(draft, docs, mech) {
  return docs.map((d) => {
    const text = d.text ?? "";
    const low = text.toLowerCase();
    const spans = [[0, Math.min(text.length, HEAD_CHARS)]];
    draft.claims.forEach((c, i) => {
      if (c.url !== d.url && c.url !== d.finalUrl) return;
      if (!mech.quotes[i]) {
        spans.push([0, Math.min(text.length, 4000)]);
        return;
      }
      const probe = String(c.quote).toLowerCase().replace(/\s+/g, " ").slice(0, 40);
      const at = low.replace(/\s+/g, " ").indexOf(probe);
      if (at >= 0) spans.push([Math.max(0, at - WINDOW), Math.min(text.length, at + probe.length + WINDOW)]);
    });
    spans.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [a, b] of spans) {
      const last = merged.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    let out = merged.map(([a, b]) => text.slice(a, b)).join("\n[…]\n");
    if (out.length > DOC_CAP) out = out.slice(0, DOC_CAP) + "\n[…]";
    return { ...d, text: out };
  });
}

export async function factCheck(draft, docs, mech, { run }) {
  docs = excerptDocs(draft, docs, mech);
  const prompt = `
Драфт:
# ${draft.title}
${draft.description}

${draft.body}

Таблица цитат и механическая сверка:
${draft.claims.map((c, i) => `${i + 1}. ${c.claim}\n   источник: ${c.url}\n   цитата: «${c.quote}»\n   в тексте источника: ${mech.quotes[i] ? "найдена дословно" : "НЕ НАЙДЕНА"}`).join("\n") || "— таблица пуста"}

Ссылки в тексте: ${mech.badLinks.length ? `ведут не на первоисточники: ${mech.badLinks.join(", ")}` : "все ведут на первоисточники из списка"}

Первоисточники (начало документа и фрагменты вокруг цитат):
${sourcesBlock(docs)}
`.trim();
  const { json } = await call("check", { system: CHECK_SYSTEM(), prompt, schema: CHECK_SCHEMA, run, slug: draft.slug });
  return json;
}

// ─── правка ─────────────────────────────────────────────────────────────

const EDIT_SYSTEM = () => `
Ты — редактор рубрики LEAP News. Берёшь проверенный драфт, применяешь
понижения фактчекера и делаешь из него готовую к публикации статью:
заголовок, лид, стиль, ритм. Финальное решение: publish или killed.

${SINGLE_SHOT}

Понижения фактчекера применяются ОБЯЗАТЕЛЬНО и без споров: это
формулировки, которые иначе не подтверждаются источником. Новых фактов не
добавляешь, ссылки не меняешь и не добавляешь — только те, что уже стоят в
тексте. body — Markdown без frontmatter, первый абзац — лид.

Правила редактора:
${agentRules("editor", [
  "Жёсткие ограничения твоей свободы",
  "Шаг 3 — Проработай заголовок",
  "Шаг 4 — Проработай лид",
  "Шаг 5 — Проработай тело статьи",
  "Твои границы",
])}

Редполитика:
${policySlice("editor")}
`.trim();

const EDIT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "reason", "title", "description", "body", "changes"],
  properties: {
    decision: { type: "string", enum: ["publish", "killed"] },
    reason: { type: "string" },
    title: { type: "string" },
    description: { type: "string" },
    body: { type: "string" },
    changes: { type: "array", items: { type: "string" } },
  },
};

export async function editDraft(draft, check, { run }) {
  const prompt = `
Драфт:
# ${draft.title}
description: ${draft.description}
жанр: ${draft.genre}

${draft.body}

Вердикт фактчека: ${check.verdict} (уверенность ${check.confidence}%)
Понижения, применить обязательно:
${check.issues.map((x, i) => `${i + 1}. ${x.where}: ${x.problem}\n   замена: ${x.fix}`).join("\n") || "— нет"}
`.trim();
  const { json } = await call("edit", { system: EDIT_SYSTEM(), prompt, schema: EDIT_SCHEMA, run, slug: draft.slug });
  return json;
}

// ─── SEO ────────────────────────────────────────────────────────────────

function tagVocabulary() {
  try {
    const v = JSON.parse(readRepo("config/generated/tag-vocabulary.json"));
    return (v.tags ?? []).slice(0, 300).map((t) => t.t).join(", ");
  } catch {
    return "";
  }
}

const SEO_SYSTEM = () => `
Ты — SEO-редактор LEAP News. Финализируешь метаданные готовой статьи:
description под поисковую выдачу, теги из словаря редакции, рубрику,
решение о рассылке в Telegram. Заголовок и текст не трогаешь.

${SINGLE_SHOT}

Словарь тегов редакции (бери отсюда; новый тег — только если ни один не
подходит):
${tagVocabulary()}

Правила SEO:
${agentRules("seo", [
  "Шаг 3 — Уточни description",
  "Шаг 4 — Подбери теги",
  "Шаг 5 — Уточни категорию",
  "Шаг 6 — Реши, идёт ли в Telegram-канал",
])}

Редполитика:
${policySlice("seo")}
`.trim();

const SEO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["description", "tags", "category", "broadcast", "tgScore"],
  properties: {
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    category: { type: "string", enum: CATEGORIES },
    broadcast: { type: "boolean" },
    tgScore: { type: "integer" },
  },
};

export async function seoMeta(article, { run }) {
  const prompt = `
Рубрика по отбору: ${article.category}
# ${article.title}
description: ${article.description}

${article.body.slice(0, 2500)}
`.trim();
  const { json } = await call("seo", { system: SEO_SYSTEM(), prompt, schema: SEO_SCHEMA, run, slug: article.slug });
  return json;
}

// ─── перевод ────────────────────────────────────────────────────────────

const TRANSLATE_SYSTEM = () => `
Ты — переводчик LEAP News. Переносишь готовую русскую статью на другой
язык, сохраняя цифры, ссылки, атрибуцию и терминологию редакции. Не правишь
факты, не меняешь структуру, не переписываешь заголовок по своему вкусу.

${SINGLE_SHOT}

body — Markdown без frontmatter. Все ссылки [текст](адрес) — с теми же
адресами, что в оригинале, переводится только текст ссылки.

Правила переводчика:
${agentRules("translator", [
  "Что переносится дословно и не может измениться",
  "Что переводится по-настоящему",
  "Узбекский",
  "Английский",
  "Чего не делаешь никогда",
])}

Глоссарий редакции:
${readRepo("docs/terminology-glossary.md")}

Редполитика:
${policySlice("translator")}
`.trim();

const TRANSLATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "description", "body", "sourceNames", "tags", "imageAlt"],
  properties: {
    title: { type: "string" },
    description: { type: "string" },
    body: { type: "string" },
    sourceNames: { type: "array", items: { type: "string" } },
    tags: { type: "array", items: { type: "string" } },
    imageAlt: { type: "string" },
  },
};

export async function translate(article, lang, { run }) {
  const target = lang === "uz" ? "узбекский (латиница)" : "английский";
  const prompt = `
Переведи на ${target}.

title: ${article.title}
description: ${article.description}
tags: ${JSON.stringify(article.tags)}
названия источников (по порядку): ${JSON.stringify(article.sources.map((s) => s.name))}
alt картинки: ${article.image?.alt ?? ""}

body:
${article.body}
`.trim();
  const { json } = await call(`translate-${lang}`, { system: TRANSLATE_SYSTEM(), prompt, schema: TRANSLATE_SCHEMA, run, slug: article.slug });
  return json;
}
