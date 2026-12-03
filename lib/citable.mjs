// Можно ли ставить ссылку на этот адрес — по конфигам, а не по памяти модели.
//
// Право на ссылку уже размечено в config/news-sources.json и
// config/telegram-channels.json (поле citable, тип источника) и в списке
// официальных доменов factCheckSkip. Раньше это знание сидело в голове
// корреспондента и фактчекера и проверялось ими же — то есть дважды
// оплачивалось и всё равно иногда пропускалось. Здесь это справочник:
// адрес на входе, вердикт на выходе.
//
// Вердикты:
//   source      — первоисточник, ссылку ставим
//   attributed  — канал с неподтверждённой принадлежностью: ссылку ставим
//                 только с оговоркой, прямая публикация запрещена
//   signal      — СМИ или чужой пересказ: читаем, ссылку не ставим никогда
//   unknown     — нет в справочнике: решает фактчек, по умолчанию не ставим

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Регистрируемый домен: feeds.bloomberg.com → bloomberg.com,
// feeds.bbci.co.uk → bbci.co.uk. Лента и сами статьи живут на разных
// поддоменах (rss.dw.com против www.dw.com), и без этого статья агентства,
// чья лента у нас заведена, считалась неизвестным источником.
function baseDomain(host) {
  const p = host.split(".");
  const sld = p.at(-2) ?? "";
  const keep = p.length >= 3 && /^(co|com|gov|org|net|ac|edu)$/.test(sld) ? 3 : 2;
  return p.slice(-keep).join(".");
}

function verdictFor(src) {
  if (src.type === "attributed") return "attributed";
  if (typeof src.citable === "boolean") return src.citable ? "source" : "signal";
  // У Telegram-каналов флага нет: право на ссылку определяет тип.
  if (src.type === "source") return "source";
  return "signal";
}

let cache = null;

function load() {
  if (cache) return cache;
  const byHost = new Map();
  const byChannel = new Map();

  const news = read("config/news-sources.json");
  for (const sec of ["rss", "api", "scrape", "htmlScrape"]) {
    for (const s of news[sec] ?? []) {
      const h = hostOf(s.url ?? s.listUrl ?? "");
      if (!h) continue;
      const rec = { id: s.id, name: s.name, verdict: verdictFor(s), type: s.type };
      if (!byHost.has(h)) byHost.set(h, rec);
      const base = baseDomain(h);
      if (!byHost.has(base)) byHost.set(base, rec);
    }
  }
  for (const s of news.citableReference?.entries ?? []) {
    const h = hostOf(s.url);
    if (h) byHost.set(h, { id: s.id, name: s.name, verdict: s.citable === false ? "signal" : "source", type: s.type ?? "source" });
  }

  const tg = read("config/telegram-channels.json");
  for (const c of tg.channels ?? []) {
    const handle = String(c.handle ?? c.id ?? "").replace(/^@/, "").toLowerCase();
    if (handle) byChannel.set(handle, { id: c.id, name: c.name, verdict: verdictFor(c), type: c.type, attributionFormula: c.attributionFormula ?? null });
  }

  // Официальные домены — первоисточник вместе со всеми поддоменами:
  // ifs.imv.uz такой же сайт ведомства, как imv.uz.
  const policy = read("config/newsroom-policy.json");
  const official = policy.factCheckSkip?.officialDomains ?? [];

  cache = { byHost, byChannel, official };
  return cache;
}

/**
 * @returns {{verdict: "source"|"attributed"|"signal"|"unknown", id?: string, name?: string, official?: boolean, attributionFormula?: string|null}}
 */
export function classify(url) {
  const { byHost, byChannel, official } = load();
  const host = hostOf(url);
  if (!host) return { verdict: "unknown" };
  if (host === "leap.uz") return { verdict: "signal", name: "LEAP News" };

  if (host === "t.me") {
    const m = url.match(/t\.me\/(?:s\/)?([A-Za-z0-9_]+)/);
    const ch = m && byChannel.get(m[1].toLowerCase());
    return ch ? { ...ch } : { verdict: "unknown" };
  }

  const isOfficial = official.some((d) => host === d || host.endsWith(`.${d}`));
  if (isOfficial) return { verdict: "source", type: "source", official: true, name: host };

  // Сначала точный хост, потом родительский домен: news.un.org → un.org.
  const parts = host.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const hit = byHost.get(parts.slice(i).join("."));
    if (hit) return { ...hit };
  }
  // Государственные домены верхнего уровня: сайт любого госоргана —
  // первоисточник по заявлениям своих должностных лиц (citableReference.rule).
  if (/\.gov\.uz$|^gov\.uz$|\.gov$|\.gov\.[a-z]{2}$|\.gc\.ca$|\.europa\.eu$|\.int$/.test(host)) {
    return { verdict: "source", type: "source", official: true, name: host };
  }
  return { verdict: "unknown" };
}
