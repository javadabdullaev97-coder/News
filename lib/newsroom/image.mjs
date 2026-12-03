// Главная картинка материала — кодом, с проверкой глазами модели.
//
// ЧТО БЫЛО НЕ ТАК. Жалобы владельца на «некачественные и неправильные фото»
// сводились к трём причинам:
//   1. Telegram через публичную страницу отдаёт фото не больше 800 px по
//      длинной стороне (замер 03.12.2026: пост ЦОДД — 640×800), а кадр
//      сайта 1600×900. prepare-image.py разрешал растягивать до 2,5 раза —
//      отсюда мыло почти на каждом снимке из канала ведомства.
//   2. Бильд брал что находилось: инфографику с текстом вместо снимка,
//      логотип, чужой кадр из стока, который к новости не относится.
//   3. og:image агентских страниц (BBC, PBS, Reuters) — это лицензионные
//      фото агентств, а не наши.
//
// ЧТО ТЕПЕРЬ. Кандидаты — только кадры официальных источников (сайт
// ведомства, канал ведомства, пресс-служба компании): фото события от его
// участника «то» по определению, и права на него понятны. Каждый кадр
// проходит три фильтра:
//   - размер: длинная сторона не меньше MIN_WIDTH и горизонтальная форма —
//     растягивать больше чем на треть не даём;
//   - глаза модели: фотография ли это, не текстовая ли карточка, не логотип,
//     показывает ли героя новости, нет ли чужого водяного знака (Haiku,
//     около $0,001 за кадр);
//   - нет годного кадра — фототека, но только по правилам bild-gate
//     (абстрактные темы вроде курса и ставки, и никого из людей в тексте);
//   - нет и там — картинки нет, и публикатор спросит владельца в боте.
// Наугад ничего не ставится.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { callModel } from "../llm.mjs";
import { classify } from "../citable.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CFG = JSON.parse(readFileSync(join(ROOT, "config/newsroom-pipeline.json"), "utf8"));

// 1600 / 1,33 ≈ 1200: дальше апскейл уже виден глазом в ленте.
const MIN_WIDTH = 1200;
const MAX_BYTES = 12_000_000;
const UA = "LEAP-News-Aggregator/1.0 (+https://leap.uz; contact: team@leap.uz)";

/** Размер картинки по заголовку файла — без декодирования и без зависимостей. */
export function imageSize(buf) {
  if (buf.length > 24 && buf.toString("ascii", 1, 4) === "PNG") {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), type: "image/png" };
  }
  if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, type: "image/webp" };
    if (kind === "VP8L") {
      const b = buf.readUInt32LE(21);
      return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1, type: "image/webp" };
    }
    if (kind === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3), type: "image/webp" };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      // SOF0–SOF15, кроме DHT (C4), JPG (C8) и DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), type: "image/jpeg" };
      }
      i += 2 + len;
    }
  }
  return null;
}

async function download(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": UA, Accept: "image/*" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error("файл больше 12 МБ");
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

const VISION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["shows", "isPhoto", "textCard", "logoOrBranding", "matchesSubject", "foreignWatermark", "alt"],
  properties: {
    shows: { type: "string" },
    isPhoto: { type: "boolean" },
    textCard: { type: "boolean" },
    logoOrBranding: { type: "boolean" },
    matchesSubject: { type: "boolean" },
    foreignWatermark: { type: "boolean" },
    alt: { type: "string" },
  },
};

async function lookAt(buf, mediaType, article, { run }) {
  const { json } = await callModel({
    stage: "image-check",
    ...(CFG.models["image-check"] ?? { model: "haiku", effort: "low" }),
    system:
      "Ты бильд-редактор новостного издания. Смотришь на кадр-кандидат в главную картинку статьи и отвечаешь строго по схеме. " +
      "isPhoto — это фотография реального места, людей или объекта, а не схема, плакат, коллаж или рендер. " +
      "textCard — на кадре крупный текст, инфографика или карточка с надписями. " +
      "logoOrBranding — кадр в основном логотип, эмблема, заставка канала. " +
      "matchesSubject — кадр показывает героя или место именно этой новости. " +
      "foreignWatermark — на кадре водяной знак или логотип другого СМИ. " +
      "alt — одно предложение по-русски до 150 знаков: что реально видно на кадре.",
    prompt: `Статья: ${article.title}\nЧто должно быть на картинке: ${article.visualSubject || "герой или место новости"}`,
    images: [{ mediaType, base64: buf.toString("base64") }],
    schema: VISION_SCHEMA,
    run,
    slug: article.slug,
  });
  return json;
}

/** Кадры официальных источников — только у них понятны и предмет, и права. */
function candidates(docs) {
  const out = [];
  for (const d of docs) {
    if (!d.ogImage || /logo|favicon|default|placeholder|avatar|share-image/i.test(d.ogImage)) continue;
    const c = classify(d.url);
    const official = c.official || c.type === "source";
    if (!official || c.verdict !== "source") continue;
    out.push({ url: d.ogImage, from: d.url, credit: c.name ?? d.name ?? null });
  }
  return out.slice(0, 3);
}

/** Фототека — по правилам bild-gate: абстрактная тема и никого из людей. */
function stockFallback(article) {
  const dir = mkdtempSync(join(tmpdir(), "leap-bild-"));
  try {
    const draft = join(dir, `${article.slug}.mdx`);
    const notes = join(dir, "notes.md");
    writeFileSync(
      draft,
      `---\ntitle: ${JSON.stringify(article.title)}\ncategory: ${JSON.stringify(article.category)}\ntags: ${JSON.stringify(article.tags ?? [])}\n---\n\n${article.body}\n`,
    );
    // Годного официального кадра нет — значит явного визуального субъекта
    // для главной у материала нет. Остальные условия bild-gate (тема из
    // фототеки, никого из людей в тексте) проверит он сам.
    writeFileSync(notes, "## Main visual subject\nнет явного субъекта\n");
    const out = execFileSync(process.execPath, [join(ROOT, "scripts/bild-gate.mjs"), draft, "--json", "--notes", notes], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const r = JSON.parse(out);
    return r.skip && r.photo ? r : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @returns {{strategy: "primary-source"|"stock"|"owner", url: string|null,
 *            alt?: string, credit?: string|null, tried: object[], prepared?: object}}
 *
 * prepareInto — папка репозитория: кадр сразу готовится prepare-image.py
 * в public/images/posts/<месяц>/<slug>-01.jpg. Без неё (пробный прогон)
 * файл кладётся в saveDir как есть.
 */
export async function chooseImage(article, docs, { run, saveDir = null, prepare = false, month }) {
  const tried = [];
  for (const c of candidates(docs)) {
    let buf;
    try {
      buf = await download(c.url);
    } catch (e) {
      tried.push({ from: c.from, verdict: `не скачался: ${e.message}` });
      continue;
    }
    const size = imageSize(buf);
    if (!size) {
      tried.push({ from: c.from, verdict: "не картинка" });
      continue;
    }
    if (size.w < MIN_WIDTH || size.h > size.w) {
      tried.push({ from: c.from, size: `${size.w}×${size.h}`, verdict: size.h > size.w ? "вертикальный или квадратный" : `меньше ${MIN_WIDTH} px — будет мыло` });
      continue;
    }
    const v = await lookAt(buf, size.type, article, { run });
    const why = [!v.isPhoto && "не фотография", v.textCard && "текстовая карточка", v.logoOrBranding && "логотип", !v.matchesSubject && "не про эту новость", v.foreignWatermark && "чужой водяной знак"].filter(Boolean);
    if (why.length) {
      tried.push({ from: c.from, size: `${size.w}×${size.h}`, verdict: why.join(", "), shows: v.shows.slice(0, 200) });
      continue;
    }

    const ext = size.type === "image/png" ? "png" : size.type === "image/webp" ? "webp" : "jpg";
    if (prepare) {
      const dir = mkdtempSync(join(tmpdir(), "leap-img-"));
      try {
        const src = join(dir, `original.${ext}`);
        writeFileSync(src, buf);
        const out = execFileSync("python3", [join(ROOT, "scripts/prepare-image.py"), src, article.slug, `--month=${month}`], { encoding: "utf8", cwd: ROOT });
        const report = JSON.parse(out.trim().split("\n").pop());
        return { strategy: "primary-source", url: report.url ?? `/images/posts/${month}/${article.slug}-01.jpg`, alt: v.alt, credit: c.credit, tried, prepared: report };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (saveDir) {
      mkdirSync(saveDir, { recursive: true });
      writeFileSync(join(saveDir, `${article.slug}.${ext}`), buf);
    }
    return { strategy: "primary-source", url: c.url, alt: v.alt, credit: c.credit, size: `${size.w}×${size.h}`, tried };
  }

  const stock = stockFallback(article);
  if (stock) {
    return { strategy: "stock", url: stock.photo.url, alt: stock.photo.alt?.ru ?? null, credit: stock.photo.credit ?? null, tried, note: stock.reason };
  }
  return { strategy: "owner", url: null, tried, note: "годного кадра нет — публикатор спросит владельца в боте" };
}
