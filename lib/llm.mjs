// Единственная дверь, через которую конвейер ходит к модели.
//
// ЗАЧЕМ ОДНА ДВЕРЬ. До декабря 2026 модели вызывались изнутри сессии Claude
// Code: планёрка шла часовой сессией, агенты — субагентами, и каждый делал
// 20–40 шагов, на каждом заново перечитывая весь накопленный контекст.
// Недельный лимит подписки сгорал за два дня. Здесь вызов одноразовый:
// правила роли в системном промпте, готовый материал на входе, ответ на
// выходе. Ни инструментов, ни сети, ни шагов.
//
// Через эту же дверь идёт учёт: каждый вызов пишет строку в
// content/state/llm-usage.jsonl, и до каждого вызова проверяется суточный
// бюджет. Сжечь лимит за два дня становится невозможно по устройству,
// а не по обещанию.
//
// ДВИЖОК. Сейчас один — `claude -p`, безголовый Claude Code по подписке
// (в CI — с токеном от `claude setup-token`). Ключ API подключится сюда же
// вторым движком: остальной конвейер про способ оплаты не знает.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let USAGE_LOG = join(ROOT, "content/state/llm-usage.jsonl");

/** Пробный прогон пишет расход в свой журнал и считает бюджет по нему же:
 *  замеры теста не должны съедать суточную норму боевого выпуска. */
export function setUsageLog(path) {
  USAGE_LOG = path;
}
const BUDGET = join(ROOT, "config/newsroom-pipeline.json");

// Linux не пропустит в один аргумент больше 128 КБ (MAX_ARG_STRLEN), а
// кириллица — два байта на знак: правила редактора вместе со срезом
// редполитики к этому потолку подходят. Длинный системный промпт делится
// на --system-prompt и --append-system-prompt по границе абзаца.
const ARG_LIMIT_BYTES = 120_000;

const TIMEOUT_MS = 6 * 60_000;

export class BudgetExceeded extends Error {
  constructor(spent, limit) {
    super(`суточный бюджет исчерпан: ${spent.toFixed(2)} из ${limit.toFixed(2)} у.е.`);
    this.name = "BudgetExceeded";
    this.spent = spent;
    this.limit = limit;
  }
}

function loadBudget() {
  try {
    return JSON.parse(readFileSync(BUDGET, "utf8"));
  } catch {
    return { dailyUsd: 0 };
  }
}

/** Сутки — ташкентские: лимит отсчитывается от полуночи по Ташкенту. */
function tashkentDay(ms = Date.now()) {
  return new Date(ms + 5 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Сколько уже потрачено за ташкентские сутки.
 *
 * Мера — стоимость вызова по прейскуранту API (costUsd из ответа CLI).
 * На подписке денег за вызов не берут, но лимит подписки тоже считается
 * от объёма и класса модели, а цена по прейскуранту — единственная мера,
 * которая учитывает и то и другое одним числом. Норма в config — это
 * доля недельного лимита, переведённая в ту же меру по замерам.
 */
export function spentToday(day = tashkentDay()) {
  if (!existsSync(USAGE_LOG)) return 0;
  let sum = 0;
  for (const line of readFileSync(USAGE_LOG, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.day === day) sum += Number(r.costUsd) || 0;
    } catch {
      // битая строка журнала — не повод останавливать выпуск
    }
  }
  return sum;
}

function splitSystem(text) {
  if (Buffer.byteLength(text) <= ARG_LIMIT_BYTES) return [text, null];
  const paras = text.split(/\n\n/);
  const head = [];
  let bytes = 0;
  while (paras.length && bytes + Buffer.byteLength(paras[0]) + 2 <= ARG_LIMIT_BYTES) {
    const p = paras.shift();
    bytes += Buffer.byteLength(p) + 2;
    head.push(p);
  }
  const tail = paras.join("\n\n");
  if (Buffer.byteLength(tail) > ARG_LIMIT_BYTES) {
    throw new Error(`системный промпт ${Buffer.byteLength(text)} байт — больше двух аргументов CLI`);
  }
  return [head.join("\n\n"), tail];
}

function runCli(args, input, { stream = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`вызов модели не уложился в ${TIMEOUT_MS / 60_000} мин`));
    }, TIMEOUT_MS);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!out.trim()) return reject(new Error(`claude -p вернул код ${code} без ответа: ${err.slice(0, 400)}`));
      try {
        if (stream) {
          // В потоковом выводе итог — строка с type: "result", последняя из таких.
          const result = out
            .split("\n")
            .filter(Boolean)
            .map((l) => {
              try {
                return JSON.parse(l);
              } catch {
                return null;
              }
            })
            .filter((x) => x?.type === "result")
            .pop();
          if (!result) throw new Error("нет итоговой строки");
          return resolve(result);
        }
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`claude -p вернул не JSON (код ${code}): ${out.slice(0, 400)}`));
      }
    });
    child.stdin.end(input);
  });
}

/**
 * Один вызов модели.
 *
 * @param {object} o
 * @param {string} o.stage     этап конвейера — для журнала и разбора расхода
 * @param {string} o.model     "haiku" | "sonnet" | "opus"
 * @param {string} o.system    правила роли (кэшируется между вызовами)
 * @param {string} o.prompt    материал этого вызова
 * @param {object} [o.schema]  JSON Schema ответа; без неё ответ — текст
 * @param {string} [o.effort]  low | medium | high
 * @param {string} [o.run]     идентификатор прогона
 * @param {string} [o.slug]    материал, к которому относится вызов
 */
export async function callModel({ stage, model, system, prompt, schema, effort, run, slug, tools = [], maxTurns, images = [] }) {
  const budget = loadBudget();
  const limit = Number(budget.dailyUsd) || 0;
  if (limit > 0) {
    const spent = spentToday();
    if (spent >= limit) throw new BudgetExceeded(spent, limit);
  }

  const [sys, sysTail] = splitSystem(system);
  const args = [
    "-p",
    "--model", model,
    // Ни инструментов, ни сети: всё, что нужно, уже лежит в промпте.
    // Агентный цикл и был тем, что сжигало лимит. Исключение — поиск
    // первоисточника: ему дан один инструмент и потолок шагов.
    "--tools", tools.join(","),
    ...(tools.length ? ["--allowedTools", ...tools] : []),
    ...(maxTurns ? ["--max-turns", String(maxTurns)] : []),
    "--system-prompt", sys,
    ...(sysTail ? ["--append-system-prompt", sysTail] : []),
    // Картинку в текстовом промпте не передать: она уходит отдельным блоком
    // сообщения, а это умеет только потоковый формат ввода — и он требует
    // потокового вывода.
    ...(images.length
      ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
      : ["--output-format", "json"]),
    "--no-session-persistence",
    // Настройки, хуки и MCP репозитория вызову не нужны и стоят токенов.
    "--setting-sources", "",
    "--strict-mcp-config",
    ...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
    ...(effort ? ["--effort", effort] : []),
  ];

  const started = Date.now();
  const input = images.length
    ? JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            ...images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.mediaType, data: im.base64 } })),
            { type: "text", text: prompt },
          ],
        },
      }) + "\n"
    : prompt;
  const res = await runCli(args, input, { stream: images.length > 0 });
  const u = res.usage ?? {};
  const row = {
    at: new Date().toISOString(),
    day: tashkentDay(),
    run: run ?? null,
    stage,
    slug: slug ?? null,
    model: Object.keys(res.modelUsage ?? {})[0] ?? model,
    input: u.input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    costUsd: Number(res.total_cost_usd) || 0,
    ms: Date.now() - started,
    ok: !res.is_error,
  };
  mkdirSync(dirname(USAGE_LOG), { recursive: true });
  appendFileSync(USAGE_LOG, JSON.stringify(row) + "\n");

  if (res.is_error) throw new Error(`модель вернула ошибку на этапе ${stage}: ${String(res.result).slice(0, 300)}`);
  if (res.stop_reason === "refusal") throw new Error(`модель отказалась на этапе ${stage}`);

  let json = null;
  if (schema) {
    json = res.structured_output ?? null;
    if (!json) {
      try {
        json = JSON.parse(res.result);
      } catch {
        throw new Error(`этап ${stage}: ответ не по схеме`);
      }
    }
  }
  return { text: res.result ?? "", json, usage: row };
}
