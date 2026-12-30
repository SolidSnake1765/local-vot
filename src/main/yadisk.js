// Яндекс Диск через официальный REST API: загрузка в папку приложения
// («Приложения/<имя приложения>»), публикация, снятие публикации, удаление.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { requestSignal } from "./request.js";
import { randomUUID } from "node:crypto";
import https from "node:https";
import path from "node:path";
import { log } from "./log.js";

const API = "https://cloud-api.yandex.net/v1/disk";
const RETRY_DELAYS = [2_000, 5_000, 10_000];
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error("Отменено"));
  const onAbort = () => { clearTimeout(t); reject(new Error("Отменено")); };
  const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});

// Диск режет загрузку через API до ~128 КиБ/с для видео, архивов и т.п. — скорость назначается
// при выдаче ссылки на загрузку. Если запросить ссылку от имени официальной программы Диска,
// ограничения нет (так делает библиотека yadisk, spoof_user_agent). Проверено 2026-09-28:
// 20 МБ за 1 с вместо 160 с. Намеренное ограничение Яндекса — лазейку могут закрыть.
const UPLOAD_LINK_HEADERS = { "User-Agent": 'Yandex.Disk {"os":"windows"}' };

async function api(token, method, endpoint, params = {}, signal, extraHeaders = {}) {
  const url = `${API}${endpoint}?${new URLSearchParams(params)}`;
  // Диск иногда отвечает 500/503 на ровном месте — повторяем; 4xx (нет прав, нет файла) не повторяем
  for (let attempt = 0; ; attempt++) {
    let res, text;
    try {
      res = await fetch(url, { method, headers: { ...extraHeaders, Authorization: `OAuth ${token}` }, signal: requestSignal(signal) });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted || attempt >= RETRY_DELAYS.length) throw e;
      log.warn("Диск", `${method} ${endpoint}: сбой сети, повтор ${attempt + 1}`, e);
      await sleep(RETRY_DELAYS[attempt], signal);
      continue;
    }
    // при сбое Диск отвечает и HTML-страницей (502/504) — разбор не должен ронять повтор
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* не JSON */ }
    if (res.ok) return data;
    // 423 у загрузки — лимит загрузки (ниже); у остальных — «над ресурсом выполняется другая операция»
    // (было у публикации сразу после загрузки): это временно — повторяем, как 500/503
    const busy = res.status === 423 && endpoint !== "/resources/upload";
    if ((res.status >= 500 || res.status === 429 || busy) && attempt < RETRY_DELAYS.length) {
      log.warn("Диск", `${method} ${endpoint}: ответ ${res.status}, повтор ${attempt + 1}`);
      await sleep(RETRY_DELAYS[attempt], signal);
      continue;
    }
    log.warn("Диск", `${method} ${endpoint}: ответ ${res.status}`, data.message ?? data.error ?? text.slice(0, 300));
    if (res.status === 401) throw new Error("Вход в Яндекс устарел — войдите заново");
    if (res.status === 507) throw new Error("На Яндекс Диске не хватает места");
    if (res.status === 423 && !busy) throw uploadLimitError();
    throw new Error(`Диск: ${data.message ?? data.error ?? text.slice(0, 200)} (${res.status})`);
  }
}

/**
 * 423 — Диск только для просмотра: обычно исчерпан месячный лимит загрузки (UPLOAD_TRAFFIC_LIMIT_EXCEEDED:
 * за 30 дней с первой загрузки — не больше двух объёмов Диска, на бесплатных 5 ГБ — 10 ГБ), реже — техработы.
 * code — чтобы pipeline не делал зря копии остальных видео очереди.
 */
function uploadLimitError() {
  return Object.assign(new Error("Яндекс Диск сейчас не принимает загрузки: скорее всего, исчерпан месячный лимит "
    + "загрузки этого аккаунта (за 30 дней можно загрузить не больше двух объёмов Диска — на бесплатных 5 ГБ это "
    + "10 ГБ, примерно 40 двухчасовых видео). Лимит обновится через 30 дней после первой загрузки. Можно войти "
    + "в другой аккаунт Яндекса (кнопка «Выйти» вверху) или увеличить место на Диске — и нажать «Попробовать снова»."),
  { code: "UPLOAD_LIMIT" });
}

/** Отправляет файл по адресу загрузки с отслеживанием прогресса. */
function putFile(href, file, size, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const req = https.request(href, { method: "PUT", headers: { "Content-Length": size }, signal }, (res) => {
      res.on("error", (e) => reject(Object.assign(e, { retry: true })));
      res.resume();
      res.on("end", () => {
        if (res.statusCode < 300) return resolve();
        if (res.statusCode === 423) return reject(uploadLimitError());
        if (res.statusCode === 413) {
          return reject(new Error("Облегчённая копия этого видео больше, чем тариф Яндекс Диска разрешает загружать "
            + "одним файлом (на бесплатном — 1 ГБ). Такое бывает у очень длинных видео."));
        }
        if (res.statusCode === 507) return reject(new Error("На Яндекс Диске не хватает места"));
        // 5xx (было: 504 с HTML-страницей) — временно, upload повторит; текст страницы в сообщение не тащим
        reject(Object.assign(new Error(`Диск: загрузка не удалась (${res.statusCode})`), { retry: res.statusCode >= 500 || res.statusCode === 429 }));
      });
    });
    // После отправки сервер может ещё принимать данные через медленный канал.
    const idleMs = Math.max(120_000, Math.ceil(size / (128 * 1024)) * 1000 + 60_000);
    req.setTimeout(idleMs, () => req.destroy(new Error("Яндекс Диск не отвечает при загрузке")));
    req.on("error", (e) => reject(signal?.aborted ? new Error("Отменено") : Object.assign(e, { retry: true })));
    let sent = 0;
    const stream = createReadStream(file, { highWaterMark: 64 * 1024 });
    let reportedAt = -Infinity;
    stream.on("data", (chunk) => {
      sent += chunk.length;
      if (sent === size || performance.now() - reportedAt >= 120) {
        reportedAt = performance.now();
        onProgress?.({ phase: "sending", sent, size });
      }
    });
    // Если ограничение скорости всё же сработало, байты уходят из программы за секунды (их забирает
    // сеть / VPN-клиент), а сервер отвечает «принято» минуты спустя — это отдельная фаза ожидания.
    stream.on("end", () => onProgress?.({ phase: "waiting", sent: size, size }));
    req.on("close", () => stream.destroy());
    stream.on("error", (e) => { reject(e); req.destroy(); });
    stream.pipe(req);
  });
}

/** Загружает файл в папку приложения, возвращает путь на Диске (app:/...). */
export async function upload(token, file, onProgress, signal) {
  signal?.throwIfAborted();
  const { size } = await stat(file);
  const diskPath = `app:/${Date.now()}-${randomUUID()}-${path.basename(file).replace(/[^\w.-]+/g, "_")}`;
  // обрыв связи или 5xx посреди загрузки (было: 504) — заново, с новой ссылкой; отказы по сути (лимит, место,
  // размер) — сразу
  for (let attempt = 0; ; attempt++) {
    const { href } = await api(token, "GET", "/resources/upload", { path: diskPath, overwrite: "true" }, signal,
      UPLOAD_LINK_HEADERS);
    try {
      await putFile(href, file, size, onProgress, signal);
      return diskPath;
    } catch (e) {
      if (signal?.aborted || !e.retry || attempt >= RETRY_DELAYS.length) throw e;
      log.warn("Диск", `загрузка: ${e.message}, повтор ${attempt + 1}`);
      await sleep(RETRY_DELAYS[attempt], signal);
    }
  }
}

/** Публикует файл и возвращает публичную ссылку (https://disk.yandex.ru/i/...). */
export async function publish(token, diskPath, signal) {
  await api(token, "PUT", "/resources/publish", { path: diskPath }, signal);
  // ссылка появляется не всегда сразу после публикации (было: «Диск не выдал публичную ссылку») — подождём
  for (let attempt = 0; ; attempt++) {
    const meta = await api(token, "GET", "/resources", { path: diskPath, fields: "public_url" }, signal);
    if (meta.public_url) return meta.public_url;
    if (attempt >= RETRY_DELAYS.length) throw new Error("Диск не выдал публичную ссылку");
    log.warn("Диск", `публичной ссылки ещё нет, повтор ${attempt + 1}`);
    await sleep(RETRY_DELAYS[attempt], signal);
  }
}

export async function unpublish(token, diskPath) {
  await api(token, "PUT", "/resources/unpublish", { path: diskPath });
}

/** Свободное место на Яндекс Диске, байт. */
export async function freeSpace(token, signal) {
  const d = await api(token, "GET", "", { fields: "total_space,used_space" }, signal);
  return d.total_space - d.used_space;
}

/** Файлы в папке приложения на Диске (там лежат только наши копии). */
export async function listAppFolder(token) {
  try {
    const data = await api(token, "GET", "/resources", { path: "app:/", limit: "200", fields: "_embedded.items.path" });
    // В этой папке могут быть и пользовательские файлы. Убираем только наши копии.
    // Диск может вернуть полный путь disk:/… — приводим к тому же app:/…, что хранится в очереди.
    return (data._embedded?.items ?? [])
      .map(i => path.posix.basename(i.path ?? ""))
      .filter(name => /^\d{13}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-light\.mp4$/i.test(name))
      .map(name => `app:/${name}`);
  } catch {
    return []; // папки ещё нет — значит, и убирать нечего
  }
}

/** Удаляет файл: в Корзину Диска или насовсем. */
export async function remove(token, diskPath, { permanently = false } = {}) {
  const data = await api(token, "DELETE", "/resources", { path: diskPath, permanently: String(permanently) });
  // удаление может идти в фоне — ждём завершения операции
  if (!data.href?.includes("/operations/")) return;
  const opId = data.href.split("/operations/")[1];
  for (let i = 0; i < 60; i++) {
    const op = await api(token, "GET", `/operations/${opId}`);
    if (op.status === "success") return;
    if (op.status === "failed") throw new Error("Диск: удаление не удалось");
    await sleep(1000);
  }
}
