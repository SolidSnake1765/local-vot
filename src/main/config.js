// Ключи приложения Яндекса и пользовательские настройки.
import { app } from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parallelJobsLimit } from "./limit.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * ClientID / Client secret приложения с oauth.yandex.ru. При разработке — из .env в корне проекта,
 * в собранной программе — из credentials.json рядом с этим файлом (его пишет scripts/embed-credentials.mjs).
 */
export function getCredentials() {
  return credentials("YANDEX", "yandex", "Яндекса");
}

/** То же для приложения Google (console.cloud.google.com, «Desktop app»): GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. */
export function getGoogleCredentials() {
  return credentials("GOOGLE", "google", "Google");
}

function credentials(prefix, key, who) {
  const envFile = path.join(app.getAppPath(), ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  let { [`${prefix}_CLIENT_ID`]: id, [`${prefix}_CLIENT_SECRET`]: secret } = process.env;
  const embedded = path.join(path.dirname(fileURLToPath(import.meta.url)), "credentials.json");
  if ((!id || !secret) && existsSync(embedded)) {
    const all = JSON.parse(readFileSync(embedded, "utf8"));
    // ключи Яндекса до 0.5.0 лежали в корне файла
    ({ id, secret } = all[key] ?? (key === "yandex" ? all : {}));
  }
  if (!id || !secret) {
    throw new Error(`Не заданы ключи приложения ${who}: ${prefix}_CLIENT_ID и ${prefix}_CLIENT_SECRET в файле .env`);
  }
  return { id, secret };
}

export const DEFAULT_SETTINGS = {
  outputDir: "",            // пусто — рядом с исходным видео
  saveVideo: true,          // видео с дорожкой перевода
  videoFormat: "source",    // source — в формате исходника, если он позволяет (иначе .mkv); mp4 — всегда .mp4; mkv — всегда .mkv
  embedSubs: true,          // вшить русские субтитры в видео
  saveAudio: false,         // звуковая дорожка отдельно: оригинал + перевод, как в видео (.m4a)
  saveVoice: false,         // только голос перевода, как его отдал Яндекс (.mp3)
  saveSubs: false,          // субтитры отдельно (.srt)
  autoStart: false,         // запускать перевод сразу после добавления (иначе — кнопки «Старт» / «Запустить все»)
  parallelJobs: 3,          // сколько видео одновременно готовят копию, загружаются и переводятся (сборка — сверх этого)
  diskJobs: 2,              // облегчённых копий и сборок видео сразу — по столько каждого; 1 — всё по одному видео
  keepQueue: false,         // сохранять список видео между запусками (недоделанные продолжатся), см. persist.js
  season: "auto",           // по календарю, выбранная тема круглый год или без украшений
  notifications: true,      // уведомления Windows, когда видео или вся очередь готовы (только если окно не на переднем плане)
  livelyVoice: true,        // «живые голоса» Яндекса — похожи на оригинальных говорящих
  sourceLang: "auto",       // язык видео для новых видео
  voiceGain: 1.0,           // громкость перевода
  mixMode: "duck",          // duck — приглушать оригинал под переводом; constant — постоянные уровни
  originalVolume: 30,       // громкость оригинала, % (duck — пока звучит перевод; constant — всегда)
  autoLevel: true,          // подстраивать громкость перевода под громкость оригинала
  fastAudio: false,         // быстрый режим AAC-кодировщика: вдвое быстрее, качество чуть ниже
  deletePermanently: false, // удалять копию с Диска мимо Корзины
  storage: "yandex",        // куда загружать облегчённую копию для переводчика: yandex — Яндекс Диск, google — Google Диск
};

const settingsFile = () => path.join(app.getPath("userData"), "settings.json");

// настройки читаются постоянно (очередь, сохранение, уведомления) — с диска только один раз,
// дальше из памяти; меняет их только saveSettings, она же обновляет копию в памяти
let cached = null;

export function loadSettings() {
  if (!cached) {
    try {
      cached = { ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(settingsFile(), "utf8")) };
    } catch {
      cached = { ...DEFAULT_SETTINGS };
    }
    normalizeLimits(cached);
  }
  return { ...cached };
}

function normalizeLimits(settings) {
  settings.parallelJobs = parallelJobsLimit(settings.parallelJobs);
  settings.diskJobs = parallelJobsLimit(settings.diskJobs);
}

let pendingWrite;
function flushSettings() {
  if (!pendingWrite) return;
  clearTimeout(pendingWrite);
  pendingWrite = null;
  writeFileSync(settingsFile(), JSON.stringify(cached, null, 1));
}
export { flushSettings };

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  normalizeLimits(next);
  cached = next;
  clearTimeout(pendingWrite);
  pendingWrite = setTimeout(flushSettings, 200);
  return { ...next };
}

// ---------- размер и положение окна: как закрыли, так и откроется ----------
const windowFile = () => path.join(app.getPath("userData"), "window.json");

/** { x, y, width, height, maximized } с прошлого запуска или null. */
export function loadWindowState() {
  try {
    const s = JSON.parse(readFileSync(windowFile(), "utf8"));
    return Number.isFinite(s.width) && Number.isFinite(s.height) ? s : null;
  } catch {
    return null;
  }
}

export function saveWindowState(state) {
  try {
    writeFileSync(windowFile(), JSON.stringify(state));
  } catch { /* не запомнили размер — не страшно */ }
}
