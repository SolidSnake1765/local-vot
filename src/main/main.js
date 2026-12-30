// Главный процесс: окно, вход в Яндекс, очередь заданий перевода.
import { app, BrowserWindow, dialog, ipcMain, Notification, screen, shell } from "electron";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudById, cloudOf, CLOUDS, livelyCloud, publicClouds } from "./clouds.js";
import { flushSettings, getCredentials, getGoogleCredentials, loadSettings, loadWindowState, saveSettings, saveWindowState } from "./config.js";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { describeMix, origAudio, origAudioPath, profilePath, reserveDiskTurn, runJob, STEPS, translationCacheDir, wakeDiskTurn } from "./pipeline.js";
import { loadQueue, removeQueueFile, saveQueue, serializeJob } from "./persist.js";
import { grabFrame, probe, renderPreview, setTempDir } from "./media.js";
import { VIDEO_EXT, identity, inspectFiles, installRenewal, key as fileKey } from "./imports.js";
import { limiter, MAX_PARALLEL_JOBS } from "./limit.js";
import { stopThumbHelper, windowsThumb } from "./thumbs.js";
import { isPortable, setupDataPaths, workRoot } from "./paths.js";
import { SOURCE_LANGS } from "./languages.js";
import { flushLog, hide, hideVideo, initLog, log, logDir } from "./log.js";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// портативная версия — все данные в папке data рядом с программой (до готовности приложения)
setupDataPaths();
// Одна копия программы: вторая при запуске чистит временную папку и копии на Диске — у первой пропали бы
// идущие переводы (двойной щелчок по ярлыку — частое дело). Вторая просто показывает окно первой.
// Замок — по папке данных: установленная, портативная и разработка друг другу не мешают.
const hiddenTest = !app.isPackaged && process.env.LOCAL_VOT_TEST_HIDDEN === "1"
  && Boolean(process.env.LOCAL_VOT_DATA_DIR) && process.env.LOCAL_VOT_DRY_SHUTDOWN === "1";
const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);
setTempDir(workRoot());
initLog(path.join(app.getPath("userData"), "logs"));
// ключ приложения и папка сохранения — личное, в журнале их не будет
try { hide(getCredentials().secret, "<секрет приложения>"); } catch { /* ключей нет — войти не получится, это видно и так */ }
try { hide(getGoogleCredentials().secret, "<секрет приложения Google>"); } catch { /* то же для Google */ }
hide(loadSettings().outputDir, "<папка сохранения>");
process.on("uncaughtException", (e) => log.error("программа", e));
process.on("unhandledRejection", (e) => log.error("программа", e instanceof Error ? e : new Error(String(e))));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Куда загружается облегчённая копия для переводчика (кнопка «Облако»): список облаков — clouds.js.
// Копия видео помнит своё облако по пути (job.diskPath, см. cloudOf).
const currentCloud = () => cloudById(loadSettings().storage);

let win = null;
const send = (channel, payload) => {
  win?.webContents.send(channel, payload);
  if (channel === "job:update" && (payload?.state || payload?.outputs)) schedulePersist();
};

// ---------- очередь: до parallelJobs видео одновременно, копия и сборка — по настройке diskJobs (см. pipeline.js) ----------
// job: { id, file, name, state, controller, lively, lang, diskPath, duration, voiceUsed, langUsed, outputs, replace }
// outputs — файлы, сохранённые для этого видео; replace — новая версия заменяет их (прежние — в Корзину)
// diskPath — закрытая копия на Диске: держим, пока видео в списке, чтобы переводить заново без загрузки
const jobs = new Map();
const queue = [];
let jobCounter = 0; // номер видео в журнале: «видео #3» вместо имени файла
// порядок карточек в списке (id сверху вниз): очередь выполняется в этом порядке, его меняют перетаскиванием
let order = [];
let queuePositions = new Map();
// видео, которые переводятся прямо сейчас: id → промис (при выходе ждём, пока они закроют ссылки)
const running = new Map();
// из них — занявшие место в «Одновременно переводить» (копия, загрузка, перевод); собирающиеся его уже отдали
const slots = new Set();
// итог текущей «пачки» — для уведомления, когда очередь закончится
let batch = { done: 0, failed: 0 };

function publicJob(j) {
  return { id: j.id, file: j.file, name: j.name, bytes: j.bytes ?? null, outputBytes: j.outputBytes, state: j.state, lively: j.lively, lang: j.lang,
    voiceUsed: j.voiceUsed, langUsed: j.langUsed, save: j.save ?? null,
    review: j.review, track: j.track, renew: j.renew, canReview: canReview(j) };
}

/**
 * Ход работы видео — в окно. Загрузка сообщает о каждых 64 КБ, ffmpeg — о каждой строке вывода: это сотни
 * сообщений в секунду, и окно тратило бы время на перерисовку цифр, которых глаз не успевает увидеть.
 * Поэтому проценты и подписи одного шага копятся и уходят не чаще раза в PROGRESS_MS; смена состояния
 * (шаг начат, готов, ошибка; видео готово) — сразу, вместе с накопленным.
 */
const PROGRESS_MS = 150;
function progressSender(id) {
  let pending = null;
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (pending) send("job:update", pending);
    pending = null;
  };
  const push = (patch) => {
    if (pending && pending.step !== patch.step) flush();
    pending = { ...(pending ?? { id }), ...patch };
    if (patch.state !== undefined || patch.immediate) flush();
    else timer ??= setTimeout(flush, PROGRESS_MS);
  };
  return { push, flush };
}

function enqueue(job, mode = "translate", replace = false) {
  cancelCountdown();
  previewControllers.get(job.id)?.abort();
  job.controller = new AbortController();
  job.mode = mode;
  job.replace = replace;
  job.state = "queued";
  job.steps = {};
  job.error = "";
  queue.push(job);
  needsSort = true;
  send("job:update", { id: job.id, state: "queued", reset: true, canReview: canReview(job) });
  pump();
}

/** Очередь — в порядке карточек в списке. */
function sortQueue() {
  queuePositions = new Map(order.map((id, i) => [id, i]));
  queue.sort((a, b) => queuePositions.get(a.id) - queuePositions.get(b.id));
}

/** Видео ни разу не запускалось (нет ни перевода, ни копии на Диске, ни файлов) — можно вернуть в «ожидает». */
const neverRan = (job) => !job.translation && !job.diskPath && !job.outputs?.length;
const canReview = job => Boolean(job.review && neverRan(job) &&
  (["idle", "skipped"].includes(job.state) || (job.state === "queued" && !job.duration && job.mode !== "remux")));

let needsSort = false;
let scheduled = false;
let queuePaused = false;
let shuttingDown = false;

// Пауза запрещает только новые старты. Начатые задания должны закрыть ссылки и сохранить результат.
function setPaused(on) {
  const next = Boolean(on && (queue.length || running.size));
  if (next === queuePaused || shuttingDown) return queuePaused;
  queuePaused = next;
  send("queue:paused", next);
  if (next) shutdownAfter = false;
  else pump();
  persistNow();
  return next;
}
function resetEmptyQueue() {
  if (queue.length || running.size || shuttingDown) return;
  setPaused(false);
  batch = { done: 0, failed: 0 };
}
ipcMain.handle("jobs:setPaused", (_e, on) => setPaused(on));

/**
 * Запускает видео из очереди, пока есть свободные места. Место занято от облегчённой копии до получения
 * перевода; сборку видео ждёт и делает уже без места. Копию и сборку pipeline пускает к диску по настройке
 * «Копия и сборка».
 */
function pump() {
  if (holdQueue || queuePaused || shuttingDown || scheduled || !queue.length) return;
  scheduled = true;
  setImmediate(drainQueue);
}
function drainQueue() {
  scheduled = false;
  if (holdQueue || queuePaused || shuttingDown) return;
  if (needsSort) sortQueue();
  needsSort = false;
  const { parallelJobs: limit, diskJobs } = loadSettings();
  // Не накапливать сотни ожидающих сборок и их временных файлов.
  const ceiling = limit + Math.max(2, diskJobs);
  let started = 0;
  while (slots.size < limit && running.size < ceiling && queue.length) {
    if (++started > 3) return pump();
    const job = queue.shift();
    slots.add(job.id);
    running.set(job.id, runOne(job));
  }
}

async function runOne(job) {
  // место в очереди на диск (облегчённая копия) — сразу, до любого ожидания: так видео идут к диску
  // в порядке списка. Пересборке и видео, чья копия уже на Диске, облегчённая копия не нужна
  // место в списке — приоритет у диска: из ожидающих первым идёт видео выше по списку (учитывает и
  // перетаскивание, пока ждёт); видео уже убрали из списка — в самый конец
  const listPosition = () => queuePositions.get(job.id) ?? Infinity;
  const lightTurn = job.mode === "remux" || (job.diskPath && cloudOf(job.diskPath) === currentCloud())
    ? null : reserveDiskTurn(job.controller.signal, listPosition);
  lightTurn?.catch(() => {}); // отмена в ожидании — не ошибка
  job.state = "running";
  send("job:update", { id: job.id, state: "running" });
  const scope = `видео #${job.no}`;
  const priorOutputs = job.outputs;
  const t0 = Date.now();
  let progress = null; // ход работы в окно (см. progressSender); перед итогом — сначала накопленное
  log.info(scope, job.mode === "remux" ? "пересборка из готового перевода"
    : `перевод: ${job.lively ? "живые" : "обычные"} голоса, язык ${job.lang}${job.replace ? ", заменить прежнюю версию" : ""}`);
  try {
    // вход в выбранное облако — чтобы загрузить копию (пересборке облако не нужно); вход в Яндекс — ещё и ради
    // живых голосов: при другом облаке он по желанию
    if (job.review?.stamp && (await identity(job.file))?.stamp !== job.review.stamp) {
      throw new Error("Исходный файл изменился. Уберите его из списка и добавьте заново, чтобы проверить дорожки.");
    }
    const cloud = currentCloud();
    let storeToken = null;
    if (job.mode !== "remux") {
      storeToken = await cloud.auth.getToken();
      if (!storeToken) {
        throw new Error(`Войдите в ${cloud.who} (кнопка «Облако» вверху), чтобы переводить через ${cloud.title}, или выберите там другое облако`);
      }
      // копия лежит в другом облаке (выбор облака поменяли) — убираем её, загрузится заново
      if (job.diskPath && cloudOf(job.diskPath) !== cloud) await removeDiskCopy(job);
    }
    const voice = livelyCloud();
    const token = job.mode === "remux" ? null
      : voice === cloud && storeToken ? storeToken : await voice.auth.getToken().catch(() => null);
    // настройки читаются в момент сохранения: общие + что сохранять и звук этого видео (если их меняли в карточке)
    let soundUsed = null;
    const getOptions = () => {
      const options = { ...loadSettings(), ...(job.save ?? {}), ...(job.sound ?? {}) };
      soundUsed = pickSound(options);
      return options;
    };
    progress = progressSender(job.id);
    const freeSlot = () => { if (slots.delete(job.id)) pump(); };
    // ключ облака — заново перед каждым действием (см. runJob): вход Google живёт час
    const getToken = async () => {
      const t = await cloud.auth.getToken();
      if (!t) throw new Error(`Вход в ${cloud.who} устарел — войдите заново (кнопка «Облако» вверху)`);
      return t;
    };
    const store = storeToken ? { id: cloud.id, where: cloud.where, to: cloud.to, throttledBps: cloud.throttledBps, api: cloud.api, getToken }
      : null;
    const report = (patch) => {
      if (patch.state) log[patch.state === "error" ? "warn" : "info"](scope, `${patch.step}: ${patch.state}${patch.detail ? ` — ${patch.detail}` : ""}`);
      // последнее состояние и подпись каждого шага — чтобы восстановленная карточка выглядела так же
      if (patch.step && (patch.state || patch.detail !== undefined || patch.title)) {
        const prev = job.steps?.[patch.step] ?? {};
        job.steps = { ...job.steps, [patch.step]: { state: patch.state ?? prev.state ?? null, detail: patch.detail ?? prev.detail ?? "",
          ...((patch.title ?? prev.title) ? { title: patch.title ?? prev.title } : {}) } };
      }
      progress.push(patch);
    };
    const run = runJob(job, { getOptions, token, store, mode: job.mode, makeDiskRoom: () => makeDiskRoom(cloud), lightTurn,
      listPosition, freeSlot }, report, job.controller.signal);
    const { outputs, lively, lang } = await run;
    progress.flush();
    const renewing = Boolean(job.renew?.length);
    let replacement;
    if (renewing) {
      const detail = job.steps.save?.detail;
      report({ step: "save", state: "active", detail: "Проверяем новый перевод перед заменой", progress: null });
      try {
        replacement = await installRenewal(job, outputs, p => shell.trashItem(p), job.controller.signal);
      } catch (e) {
        report({ step: "save", state: job.controller.signal.aborted ? "cancelled" : "error", detail: e.message });
        throw e;
      }
      report({ step: "save", state: "done", detail });
    } else {
      const old = (job.outputs ?? []).filter(p => fileKey(p) !== fileKey(job.file));
      replacement = await replaceOutputs(job.replace ? old : [], outputs);
    }
    const { files, stuck, warning } = replacement;
    if (renewing) {
      job.outputs = [...new Set([...(job.outputs ?? []), ...files])];
      if (files.includes(job.file)) {
        const updated = await identity(job.file);
        job.review.stamp = updated?.stamp;
        job.bytes = updated?.bytes;
      }
      job.renew = [];
      job.review.targets = [];
    } else job.outputs = [...(job.replace ? [] : job.outputs ?? []), ...files];
    job.outputBytes = undefined;
    // звук, с которым собраны файлы, закрепляется за видео: дальше его меняют только в карточке
    job.sound = soundUsed;
    job.savedSound = soundUsed;
    job.state = "done";
    job.resume = false; // успели закончить сохранение во время закрытия окна
    job.voiceUsed = lively;
    job.langUsed = lang;
    log.info(scope, `готово за ${Math.round((Date.now() - t0) / 1000)} с: ${files.map((p) => path.extname(p)).join(", ")}`
      + (stuck ? `; прежнюю версию убрать не удалось (файлов: ${stuck})` : ""), soundUsed);
    batch.done++;
    notify(`Готово: ${job.name}`, `Сохранено: ${files.map((p) => path.extname(p).slice(1).toUpperCase()).join(", ")}`);
    send("job:update", { id: job.id, state: "done", outputs: job.outputs, voiceUsed: lively, langUsed: lang, lively: job.lively, lang: job.lang,
      hasTranslation: true, preview: previewInfo(job),
      renew: job.renew, bytes: job.bytes, note: warning || (stuck ? `Прежнюю версию убрать не удалось (файлов: ${stuck}) — возможно, она открыта в плеере. Новая сохранена рядом.` : "") });
    refreshSizes([job]);
  } catch (e) {
    progress?.flush();
    job.state = job.controller.signal.aborted ? "cancelled" : "error";
    job.error = job.state === "error" ? e.message : "";
    if (job.state === "cancelled") log.info(scope, `отменено через ${Math.round((Date.now() - t0) / 1000)} с`);
    else {
      log.error(scope, e);
      batch.failed++;
      notify(`Ошибка: ${job.name}`, e.message);
    }
    // перевод получен, а сохранить не вышло — звук для карточки всё равно закрепляем (от настроек по умолчанию)
    if (job.translation && !job.sound) job.sound = pickSound(loadSettings());
    send("job:update", { id: job.id, state: job.state, error: job.state === "error" ? e.message : "", lively: job.lively, lang: job.lang,
      hasTranslation: Boolean(job.translation), preview: previewInfo(job),
      ...(priorOutputs !== job.outputs && { outputs: job.outputs }) });
    if (priorOutputs !== job.outputs) refreshSizes([job]);
  } finally {
    lightTurn?.then((release) => release(), () => {}); // не дошли до копии (ошибка, отмена) — место отдаём
    job.mode = "translate";
    running.delete(job.id);
    slots.delete(job.id);
    pump();
    // очередь закончилась — одно общее уведомление, если видео было больше одного
    if (!shuttingDown && !running.size && !queue.length) {
      const { done, failed } = batch;
      resetEmptyQueue();
      if (done + failed > 1) {
        notify("Очередь переведена", `Готово: ${done}${failed ? ` · с ошибкой: ${failed}` : ""}`);
      }
      // всё отменили сами — значит, человек у компьютера, выключать не надо
      if (shutdownAfter && done + failed > 0 && !imports.size) startShutdownCountdown();
    }
  }
}

// ---------- выключить компьютер, когда очередь закончится ----------
// Галочка — только на этот запуск (в настройки не пишется: компьютер не должен выключиться в другой раз
// неожиданно). Отсчёт ведёт главный процесс: таймеры свёрнутого окна Chromium замедляет до раза в минуту.
// Перед выключением — то же, что при закрытии: копии с Диска, временные файлы.
// проверки (tests/app.test.mjs) укорачивают отсчёт — только при запуске из исходников
const SHUTDOWN_SECONDS = (!app.isPackaged && Number(process.env.LOCAL_VOT_SHUTDOWN_SECONDS)) || 60;
let shutdownAfter = false;
let shutdownTimer = null;

function startShutdownCountdown() {
  shutdownAfter = false;
  clearTimeout(shutdownTimer);
  log.info("выключение", `очередь закончилась — компьютер выключится через ${SHUTDOWN_SECONDS} с, если не отменить`);
  send("app:shutdown", { seconds: SHUTDOWN_SECONDS, keepQueue: Boolean(loadSettings().keepQueue) });
  if (!hiddenTest) win?.flashFrame(true);
  shutdownTimer = setTimeout(shutdownComputer, SHUTDOWN_SECONDS * 1000);
}

async function shutdownComputer() {
  shutdownTimer = null;
  log.info("выключение", "выключаем компьютер");
  await shutdown();
  // проверка без настоящего выключения
  if (process.env.LOCAL_VOT_DRY_SHUTDOWN) {
    log.info("выключение", "(проверка: компьютер не выключается)");
  } else {
    // 10 с — программа успеет закрыться сама; Windows покажет своё предупреждение
    await promisify(execFile)("shutdown", ["/s", "/t", "10", "/c", "Local VOT: очередь переведена — компьютер выключается"],
      { windowsHide: true }).catch((e) => log.error("выключение", "Windows не приняла команду выключения", e));
  }
  quittingAfterShutdown = true; // уборка уже сделана — закрытие окна не должно делать её второй раз
  app.quit();
}
let quittingAfterShutdown = false;

ipcMain.handle("app:setShutdownAfter", (_e, on) => {
  shutdownAfter = !queuePaused && Boolean(on);
  log.info("выключение", shutdownAfter ? "выключить компьютер после очереди — включено" : "выключить компьютер после очереди — выключено");
});
function cancelCountdown() {
  if (!shutdownTimer) return;
  clearTimeout(shutdownTimer);
  shutdownTimer = null;
  send("app:shutdown", { cancelled: true });
  log.info("выключение", "отменено");
}
ipcMain.handle("app:cancelShutdown", cancelCountdown);

/**
 * В облаке cloud не хватает места для новой копии — убираем копии видео, которые сейчас не переводятся
 * (готовые, с ошибкой, отменённые): они нужны только для «Перевести заново» без повторной загрузки.
 * Если такое видео переведут заново, копия просто загрузится ещё раз. Возвращает, сколько копий убрано.
 */
async function makeDiskRoom(cloud) {
  let removed = 0;
  for (const job of jobs.values()) {
    if (!job.diskPath || cloudOf(job.diskPath) !== cloud || ["queued", "running"].includes(job.state)) continue;
    // мимо Корзины: в Корзине копия продолжала бы занимать место. Это временная копия программы
    // (чёрный кадр + звук), не файл пользователя
    await removeDiskCopy(job, { permanently: true });
    removed++;
  }
  if (removed) log.info("Диск", `не хватало места — убраны копии готовых видео: ${removed}`);
  return removed;
}

// ---------- список видео между запусками (настройка keepQueue, см. persist.js) ----------
// Сохраняем через 3 с после изменения (событий бывает много подряд, а в списке из сотни видео — мегабайты)
// и по очереди — записи не пересекаются.
let persistTimer = null;
let persistChain = Promise.resolve();
// восстановленные недоделанные видео ждут, пока окно покажет список: иначе свежие события карточки пришли бы
// раньше сохранённых шагов и были бы ими затёрты
let holdQueue = false;

function schedulePersist() {
  if (persistTimer || !loadSettings().keepQueue) return;
  persistTimer = setTimeout(() => persistNow(), 3000);
}

function persistNow() {
  clearTimeout(persistTimer);
  persistTimer = null;
  persistChain = persistChain.then(async () => {
    if (!loadSettings().keepQueue) return;
    const snapshot = [...order];
    const records = snapshot.map(id => {
      const job = jobs.get(id);
      return serializeJob(job, job.origProfile ? profilePath(id) : null);
    });
    await saveQueue(records, snapshot, queuePaused);
  }).catch((e) => log.warn("очередь", "список видео не сохранён", e));
  return persistChain;
}

/** Временная папка прошлого запуска: всё, кроме кэша восстановленных видео (их переводы и звук оригинала). */
function cleanWorkRoot(keepIds) {
  const root = workRoot();
  const cache = path.join(root, "cache");
  try {
    if (!keepIds.length) {
      rmSync(root, { recursive: true, force: true });
      return;
    }
    for (const name of readdirSync(root)) if (name !== "cache") rmSync(path.join(root, name), { recursive: true, force: true });
    const keep = new Set(keepIds);
    for (const name of readdirSync(cache)) {
      const id = name.replace(/-(?:orig\.mka|profile\.f32)$/, "");
      if (!keep.has(id)) rmSync(path.join(cache, name), { recursive: true, force: true });
    }
  } catch (e) {
    if (e.code !== "ENOENT") log.warn("запуск", "временные файлы прошлого запуска убраны не все", e);
  }
}

/** Видео прошлого запуска — в список; недоделанные — в очередь (продолжатся, когда окно покажет список). */
function restoreJobs(saved) {
  for (const rec of saved.jobs) {
    if (typeof rec.file !== "string" || !rec.file) continue;
    const job = { ...rec, controller: new AbortController(), no: ++jobCounter };
    job.name ||= path.basename(job.file);
    job.outputs = Array.isArray(job.outputs) ? job.outputs.filter(p => typeof p === "string" && p) : [];
    if (job.translation?.analysis && !Array.isArray(job.translation.analysis.segments)) job.translation.analysis = null;
    if (job.state !== "queued" || (job.mode === "remux" && !job.translation)) job.mode = "translate";
    job.mode ??= "translate";
    job.lang ??= "auto";
    job.track ??= 0;
    hideVideo(job.file, job.no);
    jobs.set(job.id, job);
  }
  order = [...new Set([...saved.order.filter((id) => jobs.has(id)), ...jobs.keys()])];
  for (const id of order) if (jobs.get(id).state === "queued") queue.push(jobs.get(id));
  sortQueue();
  sizesToRefresh = [...jobs.values()];
  holdQueue = queue.length > 0;
  queuePaused = holdQueue && saved.paused === true;
  // окно не спросило список (сбой интерфейса) — не держим очередь вечно
  if (holdQueue) setTimeout(() => { holdQueue = false; pump(); }, 15_000);
  log.info("очередь", `восстановлено видео: ${jobs.size}${queue.length ? `, продолжаются: ${queue.length}` : ""}`);
}

// окно при запуске: восстановленный список (карточки с шагами, файлами и прослушиванием)
let sizesToRefresh;
ipcMain.handle("jobs:list", () => {
  // После первого запроса окна обновить размеры из старых списков, не задерживая ответ.
  if (sizesToRefresh) {
    setImmediate(refreshSizes, sizesToRefresh);
    sizesToRefresh = null;
  }
  const list = order.map((id) => jobs.get(id)).filter(Boolean).map((j) => ({
    ...publicJob(j), outputs: j.outputs ?? [], hasTranslation: Boolean(j.translation), preview: previewInfo(j), error: j.error ?? "",
    steps: j.state === "queued" ? null : (j.steps ?? null),
  }));
  if (holdQueue) {
    holdQueue = false;
    setTimeout(pump, 0); // после ответа окну
  }
  return list;
});

// ---------- уведомления Windows ----------
// Имя программы для Windows (AppUserModelID). У установленной оно же стоит на ярлыке в «Пуске».
const AUMID = app.isPackaged ? "io.github.solidsnake1765.localvot" : "io.github.solidsnake1765.localvot.dev";
let aumidRegistered = null; // промис регистрации (делается один раз)

/**
 * Windows показывает уведомления только «знакомым» программам. У запуска из исходников и у портативной
 * версии нет ярлыка в «Пуске», поэтому регистрируем имя и значок в реестре пользователя
 * (HKCU\Software\Classes\AppUserModelId\<AUMID>) — официальный способ для программ без ярлыка.
 * Делается при первом уведомлении (выключены — в реестр ничего не пишем); деинсталлятор ключ убирает.
 */
function registerAumid() {
  if (process.platform !== "win32") return Promise.resolve();
  aumidRegistered ??= writeAumid();
  return aumidRegistered;
}
async function writeAumid() {
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${AUMID}`;
  const icon = app.isPackaged ? path.join(process.resourcesPath, "icon.png") : path.join(ROOT, "assets", "icon-512.png");
  const name = app.isPackaged ? "Local VOT" : "Local VOT (разработка)";
  try {
    for (const [value, data] of [["DisplayName", name], ["IconUri", icon]]) {
      await promisify(execFile)("reg", ["add", key, "/v", value, "/t", "REG_SZ", "/d", data, "/f"], { windowsHide: true });
    }
  } catch (e) {
    log.warn("уведомления", "не удалось зарегистрировать программу в Windows", e);
  }
}

/**
 * Уведомление — только если окно не на переднем плане (иначе и так всё видно) и не выключено в
 * настройках (force — кнопка «Проверить»). Плюс мигание значка на панели задач, пока окно не откроют.
 */
async function notify(title, body, { force = false } = {}) {
  if (hiddenTest || !win) return false;
  if (!force && !loadSettings().notifications) return false;
  if (!force && win.isFocused()) {
    log.info("уведомления", "не показано: окно на переднем плане");
    return false;
  }
  if (!force) win.flashFrame(true);
  if (!Notification.isSupported()) {
    log.warn("уведомления", "Windows сообщает, что уведомления не поддерживаются");
    return false;
  }
  await registerAumid(); // до первого показа: иначе Windows не знает программу и молча не покажет
  if (!win) return false;
  const n = new Notification({ title, body: String(body ?? "").slice(0, 200), icon: path.join(ROOT, "assets", "icon-512.png") });
  shownNotifications.add(n); // держим ссылку, иначе уведомление может пропасть раньше, чем по нему нажмут
  const forget = () => shownNotifications.delete(n);
  n.on("click", () => {
    forget();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  n.on("close", forget);
  n.on("failed", (_e, error) => { forget(); log.warn("уведомления", "Windows не показала уведомление", error); });
  n.on("show", () => log.info("уведомления", "показано"));
  n.show();
  return true;
}
const shownNotifications = new Set();

/**
 * Новая версия сохранена — прежние файлы того же вида (видео любого формата, .m4a, .mp3, .srt) уходят
 * в Корзину, а новые занимают их имена: «имя [RU] (2).mkv» → «имя [RU].mkv». Других видов не трогаем.
 * Возвращает итоговый список файлов видео и сколько прежних убрать не удалось (открыты в плеере).
 */
async function replaceOutputs(old, fresh) {
  const ext = (p) => path.extname(p).toLowerCase();
  const base = (p) => path.join(path.dirname(p), path.parse(p).name.replace(/ \(\d+\)$/, "")).toLowerCase();
  // видео — один вид, в каком бы формате ни было: был .mkv, стал .mp4 — прежний .mkv тоже заменяется
  const kind = (p) => (VIDEO_EXT.includes(ext(p).slice(1)) ? "video" : ext(p));
  const kinds = new Set(fresh.map(kind));
  const files = [...fresh];
  const renamed = new Set();
  const kept = [];
  // Удалённый вручную результат мог освободить имя для свежего файла.
  // Также не трогаем одно и то же имя дважды, включая различия регистра в Windows.
  const key = p => path.resolve(p).toLowerCase();
  const seen = new Set(fresh.map(key));
  let stuck = 0;
  for (const p of old) {
    if (seen.has(key(p))) continue;
    seen.add(key(p));
    if (!(await stat(p).catch(() => null))?.isFile()) continue;
    if (!kinds.has(kind(p))) {
      kept.push(p);
      continue;
    }
    try {
      await shell.trashItem(p);
    } catch {
      kept.push(p);
      stuck++;
      continue;
    }
    const i = files.findIndex((n, index) => !renamed.has(index) && ext(n) === ext(p) && base(n) === base(p));
    if (i < 0) continue;
    try {
      await rename(files[i], p);
      files[i] = p;
      renamed.add(i);
    } catch { /* остаётся с номером — не страшно */ }
  }
  return { files: [...kept, ...files], stuck };
}

// Читаем только метаданные. Недоступный диск не превращает файл в пустой.
async function fileBytes(file) {
  const info = await stat(file).catch(() => null);
  return info?.isFile() ? info.size : null;
}

async function refreshSizes(list) {
  for (let i = 0; i < list.length && !shuttingDown; i += 12) {
    await Promise.all(list.slice(i, i + 12).map(async (job) => {
      if (!jobs.has(job.id)) return;
      const outputs = job.outputs;
      const bytes = await fileBytes(job.file);
      const outputBytes = [];
      for (const file of outputs ?? []) outputBytes.push(await fileBytes(file));
      if (shuttingDown || !jobs.has(job.id) || outputs !== job.outputs) return;
      if (job.bytes === bytes && !outputBytes.length) return;
      Object.assign(job, { bytes, outputBytes });
      send("job:update", { id: job.id, bytes, outputBytes });
    }));
  }
}

// Планы остаются в главном процессе. Окно выбирает только действие и номер потока,
// оно не передаёт программе пути для удаления.
const imports = new Map();
function inQueue(except) {
  const paths = new Map();
  for (const j of jobs.values()) {
    if (j === except) continue;
    paths.set(fileKey(j.file), j.id);
    for (const t of j.renew ?? []) paths.set(fileKey(t.file), j.id);
  }
  return paths;
}

// И при импорте, и при правке карточки пути берём только из результатов проверки.
function renewalTargets(review, track, dub, occupied) {
  const targets = [];
  for (const t of review.targets) {
    if (t.embedded && dub === -1) continue;
    if (occupied.has(fileKey(t.file))) return [];
    if (t.embedded && (!Number.isInteger(dub) || !review.tracks[dub] || dub === track)) return [];
    targets.push(t.embedded ? { ...t, dub } : t);
  }
  return targets;
}

function renewalSave(settings, targets) {
  const save = { ...pickSave(settings), saveVideo: false, saveAudio: false, saveVoice: false, saveSubs: false };
  for (const target of targets) save[target.kind] = true;
  if (save.saveVideo) save.videoFormat = "source";
  return save;
}

async function addJobs(paths) {
  cancelCountdown();
  const id = randomUUID();
  const controller = new AbortController();
  imports.set(id, { controller });
  try {
    const plan = await inspectFiles(paths, loadSettings().outputDir, inQueue(),
      (done, total) => send("jobs:scanning", { done, total }), controller.signal);
    const review = plan.items.filter(i => i.review);
    if (!review.length) {
      imports.delete(id);
      return commitJobs(plan, []);
    }
    const timer = setTimeout(() => imports.delete(id), 30 * 60_000);
    timer.unref();
    imports.set(id, { plan, timer });
    return { id, count: plan.items.length, duplicateIds: [...plan.duplicates],
      review: review.map(item => ({ file: item.file, nearby: item.nearby, ...item.review })) };
  } catch (e) {
    imports.delete(id);
    if (controller.signal.aborted) return { cancelled: true };
    throw e;
  }
}

ipcMain.handle("jobs:confirm", (_e, id, choices) => {
  const pending = imports.get(id);
  if (!pending?.plan) return { added: [], duplicateIds: [], error: "Добавьте файлы ещё раз. Время выбора истекло." };
  clearTimeout(pending.timer);
  imports.delete(id);
  return choices ? commitJobs(pending.plan, choices) : { cancelled: true };
});
ipcMain.handle("jobs:stopScan", () => { for (const p of imports.values()) p.controller?.abort(); });

function commitJobs({ items, duplicates, rejected, foldersEmpty }, choices) {
  const settings = loadSettings();
  const { livelyVoice: lively, sourceLang } = settings;
  const lang = SOURCE_LANGS.some((l) => l.code === sourceLang) ? sourceLang : "auto";
  const skipped = { inList: 0, translated: 0 };
  const inList = inQueue();
  const added = [];
  let i = 0;
  for (const { file, bytes, review, repeat, name } of items) {
    const choice = review ? choices[i++] : null;
    const key = fileKey(file);
    if (inList.has(key)) {
      duplicates.add(inList.get(key));
      continue;
    }
    if (review && !["copy", "renew"].includes(choice?.mode)) { skipped.translated++; continue; }
    const track = Number.isInteger(choice?.track) && review?.tracks[choice.track] ? choice.track : review?.track ?? 0;
    const dub = choice?.dub ?? review?.targets.find(t => t.embedded)?.dub ?? -1;
    const renew = choice?.mode === "renew" ? renewalTargets(review, track, dub, inList) : [];
    if (choice?.mode === "renew" && !renew.length) { skipped.translated++; continue; }
    if (review) review.dub = Number.isInteger(dub) && review.tracks[dub] && dub !== track ? dub : -1;
    const start = settings.autoStart && !review;
    // без «Запускать сразу» видео ждёт кнопки «Старт» / «Запустить все» — можно расставить порядок
    const no = ++jobCounter;
    hideVideo(file, no);
    const size = bytes == null ? "размер неизвестен" : `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
    log.info(`видео #${no}`, `добавлено: ${path.extname(file).slice(1).toUpperCase()}, ${size}`);
    const job = { id: randomUUID(), no, file, bytes, name: path.basename(file), state: start ? "queued" : "idle",
      track, review, renew, outputStem: review?.tagged ? name : undefined,
      controller: new AbortController(), lively, lang, diskPath: null, duration: null, voiceUsed: null, langUsed: null };
    if (renew.length) job.save = renewalSave(settings, renew);
    for (const t of renew) inList.set(fileKey(t.file), job.id);
    if (repeat) duplicates.add(job.id);
    inList.set(key, job.id);
    jobs.set(job.id, job);
    queuePositions.set(job.id, order.length);
    order.push(job.id);
    if (start) queue.push(job);
    added.push(publicJob(job));
  }
  if (added.length) cancelCountdown();
  pump();
  schedulePersist();
  skipped.inList = duplicates.size;
  const note = [];
  if (skipped.translated) note.push(`при выборе дорожек: ${skipped.translated}`);
  if (skipped.inList) note.push(`уже в списке: ${skipped.inList}`);
  let text = note.length ? `Добавлено видео: ${added.length}. Пропущено — ${note.join(", ")}.` : "";
  if (foldersEmpty && !added.length && !note.length) text = "В папке нет видео.";
  let error = "";
  if (rejected.length) {
    const names = rejected.slice(0, 3).map((p) => `«${path.basename(p)}»`).join(", ")
      + (rejected.length > 3 ? ` и ещё ${rejected.length - 3}` : "");
    error = `Не подходит: ${names} — это не видео или такой формат не поддерживается.`
      + ` Подходят: ${VIDEO_EXT.map((e) => e.toUpperCase()).join(", ")}.`;
    if (added.length) error = `Добавлено видео: ${added.length}. ${error}`;
  }
  if (skipped.translated || skipped.inList || rejected.length) {
    log.info("очередь", `пропущено: уже переведены ${skipped.translated}, уже в списке ${skipped.inList}, `
      + `не видео ${rejected.length}`);
  }
  return { added, note: text, error, duplicateIds: [...duplicates] };
}

// ---------- предпрослушивание ----------
const PREVIEW_SECONDS = 20;
const previewControllers = new Map(); // id → AbortController текущей сборки куска

/**
 * Что нужно блоку «Звук этого видео»: длительность, где начинается первая фраза перевода, звук видео
 * (sound) и звук, с которым собраны сохранённые файлы (savedSound; null — файлов ещё нет).
 */
function previewInfo(job) {
  if (!job.translation?.analysis) return null;
  const first = job.translation.analysis.segments?.[0]?.[0] ?? 0;
  return { duration: job.duration, start: Math.max(0, first - 1), length: PREVIEW_SECONDS,
    sound: job.sound ?? pickSound(loadSettings()), savedSound: job.savedSound ?? null };
}

// ---------- звук видео ----------
// У каждого видео свой звук: до первого сохранения — настройки по умолчанию (панель справа),
// после — закреплённый за видео, его меняют ползунки в карточке.
const SOUND_KEYS = ["mixMode", "originalVolume", "voiceGain", "autoLevel"];
const pickSound = (o) => Object.fromEntries(SOUND_KEYS.map((k) => [k, o[k]]));

ipcMain.handle("jobs:setSound", (_e, id, patch) => {
  const job = jobs.get(id);
  if (!job) return;
  const clean = Object.fromEntries(Object.entries(patch ?? {}).filter(([k]) => SOUND_KEYS.includes(k)));
  job.sound = { ...(job.sound ?? pickSound(loadSettings())), ...clean };
  schedulePersist();
});

// ---------- что сохранять для видео ----------
// Как со звуком: пока в карточке ничего не меняли (save = null), видео сохраняется по настройкам справа
// (и следует за их изменениями); поменяли в карточке — у видео свой набор, сброс — снова как в настройках.
const SAVE_KEYS = ["saveVideo", "videoFormat", "embedSubs", "saveAudio", "saveVoice", "saveSubs"];
const pickSave = (o) => Object.fromEntries(SAVE_KEYS.map((k) => [k, o[k]]));

ipcMain.handle("jobs:setSave", (_e, id, patch) => {
  const job = jobs.get(id);
  if (!job) return null;
  if (patch === null) {
    job.save = null;
  } else {
    const clean = Object.fromEntries(Object.entries(patch ?? {}).filter(([k]) => SAVE_KEYS.includes(k)));
    job.save = { ...(job.save ?? pickSave(loadSettings())), ...clean };
  }
  schedulePersist();
  return job.save;
});

// кусок звука с текущими настройками; повторный запрос для того же видео отменяет предыдущий
ipcMain.handle("jobs:preview", async (_e, id, start) => {
  const job = jobs.get(id);
  if (!job?.translation?.analysis || ["queued", "running"].includes(job.state)) return { ok: false, error: "Готового перевода нет" };
  previewControllers.get(id)?.abort();
  const controller = new AbortController();
  previewControllers.set(id, controller);
  const from = Math.max(0, Math.min(Number(start) || 0, Math.max(0, job.duration - PREVIEW_SECONDS)));
  try {
    const settings = { ...loadSettings(), ...(job.sound ?? {}) }; // звук этого видео — как при сохранении
    // звук оригинала — из копии рядом с кэшем: прыжок по ней мгновенный даже на 40-ГБ видео
    const { data, autoGainDb } = await renderPreview(origAudio(job), job.translation.audio, from, PREVIEW_SECONDS,
      { ...settings, origLoudness: job.origLoudness ?? null, origProfile: job.origProfile ?? null,
        track: job.track ?? 0, voiceAnalysis: job.translation.analysis },
      controller.signal);
    // какие настройки применились — чтобы на слух не гадать, дошла ли смена настроек
    return { ok: true, data, start: from, note: describeMix(settings, autoGainDb) };
  } catch (e) {
    if (!controller.signal.aborted) log.warn(`видео #${job.no}`, "прослушивание не собралось", e);
    return { ok: false, error: controller.signal.aborted ? "" : e.message };
  } finally {
    if (previewControllers.get(id) === controller) previewControllers.delete(id);
  }
});

// ---------- копии на Диске и сохранённые переводы ----------
function removeTranslationCache(job) {
  job.translation = null;
  // не ждём: удаление сотен мегабайт не должно задерживать окно (при выходе папку всё равно уберёт shutdown)
  rm(translationCacheDir(job.id), { recursive: true, force: true }).catch(() => {});
  rm(origAudioPath(job.id), { force: true }).catch(() => {});
  rm(profilePath(job.id), { force: true }).catch(() => {});
}

// При очистке длинного списка не открываем сотни соединений одновременно.
const cleanupSlots = limiter(8);
/** permanently — мимо Корзины Диска независимо от настройки (Корзина тоже занимает место на Диске). */
async function removeDiskCopy(job, { permanently = null } = {}) {
  if (!job.diskPath) return;
  const diskPath = job.diskPath;
  job.diskPath = null;
  const cloud = cloudOf(diskPath);
  const token = await cloud.auth.getToken().catch(() => null);
  if (!token) return;
  const { deletePermanently } = loadSettings();
  const release = await cleanupSlots.acquire();
  try {
    await cloud.api.unpublish(token, diskPath).catch(() => {});
    await cloud.api.remove(token, diskPath, { permanently: permanently ?? deletePermanently }).catch(() => {});
  } finally {
    release();
  }
}

/**
 * Останавливает всё и ждёт идущие задания (не дольше 20 с). Дальше — по настройке keepQueue:
 * выключена — убирает копии с Диска и всю временную папку; включена — сохраняет список (идущие и ждущие
 * видео продолжатся при следующем запуске), копии на Диске и кэш переводов оставляет.
 */
async function shutdown() {
  shuttingDown = true;
  for (const p of imports.values()) p.controller?.abort();
  for (const controller of previewControllers.values()) controller.abort();
  shutdownAfter = false;
  clearTimeout(shutdownTimer);
  shutdownTimer = null;
  const keep = Boolean(loadSettings().keepQueue);
  log.info("выход", `закрытие программы; видео в списке: ${jobs.size}${running.size ? `, идёт перевод: ${running.size} — прерываем` : ""}`
    + (keep ? "; список сохраняется" : ""));
  // недоделанные продолжатся при следующем запуске — тем же делом (идущее после отмены станет «отменено»,
  // а его mode сбросится на перевод — запоминаем до отмены)
  for (const j of jobs.values()) {
    if (["queued", "running"].includes(j.state)) Object.assign(j, { resume: true, resumeMode: j.mode });
  }
  queue.length = 0;
  for (const j of jobs.values()) j.controller.abort();
  if (running.size) {
    await Promise.race([Promise.all(running.values()), new Promise((r) => setTimeout(r, 20_000))]);
  }
  await stopThumbHelper(); // его служебные файлы — во временной папке
  if (keep) {
    await persistNow();
    cleanWorkRoot([...jobs.keys()]);
    return;
  }
  await persistChain;
  removeQueueFile();
  await Promise.race([
    Promise.all([...jobs.values()].map(removeDiskCopy)),
    new Promise((r) => setTimeout(r, 20_000)),
  ]);
  await rm(workRoot(), { recursive: true, force: true, maxRetries: 3 }).catch((e) => log.warn("выход", "временная папка убрана не вся", e));
}

/** Копии, оставшиеся с прошлого раза (приложение упало или его закрыли снятием задачи); only — одно облако. */
async function purgeLeftovers(only = null) {
  const { deletePermanently } = loadSettings();
  for (const cloud of CLOUDS) {
    if (only && cloud !== only) continue;
    const token = await cloud.auth.getToken().catch(() => null);
    if (!token) continue;
    let removed = 0;
    const leftovers = await cloud.api.listAppFolder(token);
    const inUse = new Set([...jobs.values()].map((j) => j.diskPath).filter(Boolean));
    for (const p of leftovers) {
      if (inUse.has(p)) continue;
      await cloud.api.remove(token, p, { permanently: deletePermanently })
        .then(() => { removed++; })
        .catch((e) => log.warn(cloud.title, "не удалось убрать старую копию", e));
    }
    if (removed) log.info(cloud.title, `убрано копий с прошлого запуска: ${removed}`);
  }
}

// ---------- облака: вход и выход (одинаково для всех, см. clouds.js) ----------
/** Вход в облако: { loggedIn, name, usedBytes, totalBytes } (offline — вход есть, но облако не ответило). */
async function cloudStatus(cloud) {
  const token = await cloud.auth.getToken().catch(() => null);
  if (!token) return { loggedIn: false };
  try {
    const account = await cloud.auth.getAccount(token);
    return account ? { loggedIn: true, ...account } : { loggedIn: false };
  } catch (e) {
    return { loggedIn: true, name: cloud.who, offline: e.message };
  }
}

let login = null; // { cloud, controller, codeUrl } — идущий вход (один на всех)
ipcMain.handle("cloud:list", () => publicClouds());
ipcMain.handle("cloud:status", async () =>
  Object.fromEntries(await Promise.all(CLOUDS.map(async (c) => [c.id, await cloudStatus(c)]))));
ipcMain.handle("cloud:login", async (_e, id) => {
  const cloud = cloudById(id);
  login?.controller.abort();
  const current = { cloud, controller: new AbortController(), codeUrl: "" };
  login = current;
  // что показать человеку — по способу входа облака: код на странице сервиса или страница в браузере
  const ui = {
    showCode: (code) => {
      current.codeUrl = code.url;
      send("cloud:code", { id: cloud.id, ...code });
      shell.openExternal(code.url);
    },
    openUrl: (url) => shell.openExternal(url),
  };
  try {
    await cloud.auth.login(ui, current.controller.signal);
    cloud.api.resetFolderCache?.();
    purgeLeftovers(cloud);
    log.info("вход", `вход в ${cloud.who} выполнен`);
    return { ok: true };
  } catch (e) {
    if (!/отмен/i.test(e.message)) log.warn("вход", `вход в ${cloud.who} не удался`, e);
    return { ok: false, error: e.message };
  } finally {
    if (login === current) login = null;
  }
});
ipcMain.handle("cloud:cancel", () => login?.controller.abort());
ipcMain.handle("cloud:logout", async (_e, id) => {
  const cloud = cloudById(id);
  log.info("вход", `выход из ${cloud.who}`);
  // Копии видео лежат в облаке этого аккаунта: после выхода их уже не убрать, а «Перевести заново» искало бы
  // их в облаке нового аккаунта (и падало с «копия пропала»). Убираем сейчас, пока вход действует; идущие
  // переводы окно перед этим отменило — дожидаемся, пока они закроют ссылки
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (running.size) await Promise.race([Promise.all(running.values()), wait(20_000)]);
  const own = [...jobs.values()].filter((j) => j.diskPath && cloudOf(j.diskPath) === cloud);
  await Promise.race([Promise.all(own.map((j) => removeDiskCopy(j))), wait(20_000)]);
  cloud.api.resetFolderCache?.();
  await cloud.auth.logout();
  schedulePersist();
});
// страница для кода входа — только та, что программа сама показала (адрес приходит из интерфейса)
ipcMain.handle("cloud:openCodePage", () => { if (login?.codeUrl) shell.openExternal(login.codeUrl); });

// ---------- IPC ----------
// страница программы на GitHub — из package.json (repository.url), без «git+» и «.git»
const REPO_URL = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const url = (pkg.repository?.url ?? pkg.repository ?? "").replace(/^git\+/, "").replace(/\.git$/, "");
    return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url) ? url : "";
  } catch {
    return "";
  }
})();
ipcMain.handle("app:info", () => ({ queuePaused, steps: STEPS, maxParallelJobs: MAX_PARALLEL_JOBS, version: app.getVersion(), languages: SOURCE_LANGS,
  videoExt: VIDEO_EXT, repoUrl: REPO_URL, portable: isPortable() }));
ipcMain.handle("app:openRepo", () => { if (REPO_URL) shell.openExternal(REPO_URL); });
ipcMain.handle("settings:get", () => loadSettings());
ipcMain.handle("settings:set", (_e, patch) => {
  if (patch?.outputDir) hide(patch.outputDir, "<папка сохранения>");
  const next = saveSettings(patch);
  if (patch && "parallelJobs" in patch) pump();
  if (patch && "diskJobs" in patch) { wakeDiskTurn(); pump(); }
  if (patch && "keepQueue" in patch) {
    if (patch.keepQueue) persistNow();
    else {
      clearTimeout(persistTimer);
      persistTimer = null;
      persistChain = persistChain.then(removeQueueFile);
    }
  }
  return next;
});
// ошибки окна (интерфейса) — в тот же журнал
ipcMain.handle("log:renderer", (_e, message) => log.error("окно", String(message).slice(0, 4000)));
ipcMain.handle("app:openLogs", () => { if (logDir()) shell.openPath(logDir()); });

ipcMain.handle("dialog:pickVideos", async () => {
  const r = await dialog.showOpenDialog(win, {
    title: "Выберите видео",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "Видео", extensions: VIDEO_EXT }],
  });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle("dialog:pickVideoFolder", async () => {
  const r = await dialog.showOpenDialog(win, { title: "Папка с видео для перевода", properties: ["openDirectory"] });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle("dialog:pickFolder", async () => {
  const r = await dialog.showOpenDialog(win, { title: "Куда сохранять результат", properties: ["openDirectory", "createDirectory"] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle("jobs:add", (_e, files) => addJobs(files));
ipcMain.handle("jobs:review", (_e, id, choice) => {
  const job = jobs.get(id);
  if (!job || !canReview(job)) return "Видео уже запущено. Изменить выбор не удалось.";
  const { mode, track, dub } = choice ?? {};
  const { review } = job;
  if (!["copy", "renew", "skip"].includes(mode) || !Number.isInteger(track)
    || !(review.tracks[track] || (!review.tracks.length && track === 0))
    || (dub !== -1 && (!Number.isInteger(dub) || !review.tracks[dub] || dub === track))) {
    return "Проверьте выбор дорожек. Исходную дорожку заменять нельзя.";
  }
  const renew = mode === "renew" ? renewalTargets(review, track, dub, inQueue(job)) : [];
  if (mode === "renew" && !renew.length) return "Замена недоступна. Проверьте дорожки и другие видео в очереди.";
  // Запоминаем настройки отдельной копии, чтобы переключение туда и обратно их не сбрасывало.
  if (renew.length) {
    if (!job.renew?.length) review.copySave = job.save ?? null;
    if (!job.renew?.length || job.renew.some(t => t.embedded) !== renew.some(t => t.embedded)) {
      job.save = renewalSave(job.save ?? loadSettings(), renew);
    }
  } else if (job.renew?.length) {
    job.save = review.copySave ?? null;
    delete review.copySave;
  }
  if (mode === "skip" && job.state === "queued") {
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    resetEmptyQueue();
  }
  if (mode === "skip") job.state = "skipped";
  else if (job.state === "skipped") job.state = "idle";
  review.dub = dub;
  job.renew = renew;
  job.track = track;
  send("job:update", { id, state: job.state, choice: { track, dub, renew, save: job.save ?? null } });
  schedulePersist();
  return "";
});
function cancelJob(job, why) {
  log.info(`видео #${job.no}`, why);
  job.controller.abort();
  const i = queue.indexOf(job);
  if (i >= 0) {
    queue.splice(i, 1);
    // ещё не начатое видео снова просто ждёт «Старт»; начатое раньше — «Отменено» со своими кнопками
    job.state = neverRan(job) ? "idle" : "cancelled";
    send("job:update", { id: job.id, state: job.state, reset: job.state === "idle", preview: previewInfo(job) });
  }
}
ipcMain.handle("jobs:cancel", (_e, id) => {
  const job = jobs.get(id);
  if (job) cancelJob(job, "отмена по кнопке");
  resetEmptyQueue();
});
// «Отменить все»: сначала очередь (иначе освободившиеся места тут же займут следующие видео), потом идущие
ipcMain.handle("jobs:cancelAll", () => {
  shutdownAfter = false;
  for (const job of queue.splice(0)) {
    job.controller.abort();
    job.state = neverRan(job) ? "idle" : "cancelled";
    send("job:update", { id: job.id, state: job.state, reset: job.state === "idle", preview: previewInfo(job) });
  }
  for (const id of running.keys()) cancelJob(jobs.get(id), "отменить все");
  resetEmptyQueue();
});
ipcMain.handle("app:testNotification", () =>
  notify("Local VOT", "Уведомления работают: так придёт сообщение о готовом видео.", { force: true }));
// «Старт» у видео, которое ждёт запуска
ipcMain.handle("jobs:start", (_e, id) => {
  const job = jobs.get(id);
  if (job?.state === "idle") enqueue(job);
});
// «Запустить все»: все ждущие — по порядку в списке
ipcMain.handle("jobs:startAll", () => {
  for (const id of order) {
    const job = jobs.get(id);
    if (job?.state === "idle") enqueue(job);
  }
});
// новый порядок карточек после перетаскивания (id сверху вниз)
ipcMain.handle("jobs:reorder", (_e, ids) => {
  if (!Array.isArray(ids)) return;
  const known = ids.filter((id) => jobs.has(id));
  order = [...new Set([...known, ...order.filter((id) => jobs.has(id))])];
  sortQueue();
  schedulePersist();
});
// голос для видео: пока перевод не начался — просто запоминаем; после — интерфейс предложит пересоздать
ipcMain.handle("jobs:setVoice", (_e, id, lively) => {
  const job = jobs.get(id);
  if (job) job.lively = Boolean(lively);
  schedulePersist();
});
ipcMain.handle("jobs:setLang", (_e, id, lang) => {
  const job = jobs.get(id);
  if (job && SOURCE_LANGS.some((l) => l.code === lang)) job.lang = lang;
  schedulePersist();
});
// ещё один запрос к Яндексу (новая ссылка → свежий перевод) текущим голосом видео. Те же голос и язык —
// «Перевести заново»: новая версия заменяет прежнюю; другие — «Пересоздать»: прежняя остаётся
ipcMain.handle("jobs:retranslate", (_e, id) => {
  const job = jobs.get(id);
  if (!job || !["done", "error", "cancelled"].includes(job.state)) return;
  const same = job.voiceUsed === null || (job.lively === job.voiceUsed && job.lang === job.langUsed);
  enqueue(job, "translate", same);
});
// собрать видео заново из уже полученного перевода — с текущими настройками звука и сохранения
ipcMain.handle("jobs:remux", (_e, id) => {
  const job = jobs.get(id);
  if (!job?.translation || !["done", "error", "cancelled"].includes(job.state)) return;
  // Если не удалось сохранить перевод с другими голосами, прежний результат остаётся у пользователя.
  const retrySave = job.state === "error" && job.steps?.save?.state === "error";
  enqueue(job, "remux", retrySave ? job.replace !== false : true);
});
/** Убрать видео из списка: вместе с сохранённым переводом и копией на Диске (файлы на компьютере остаются). */
function dropJob(job, bulk = false) {
  previewControllers.get(job.id)?.abort();
  thumbs.delete(job.id);
  jobs.delete(job.id);
  if (!bulk) {
    const i = queue.indexOf(job);
    if (i >= 0) queue.splice(i, 1);
    order = order.filter((x) => x !== job.id);
    sortQueue();
  }
  removeTranslationCache(job);
  removeDiskCopy(job);
  schedulePersist();
}

ipcMain.handle("jobs:remove", async (_e, id) => {
  const job = jobs.get(id);
  if (!job || ["queued", "running"].includes(job.state)) return false;
  dropJob(job);
  return true;
});
// «Очистить список»: сколько видео можно убрать (для вопроса в окне программы)
ipcMain.handle("jobs:clearInfo", () => {
  const removable = [...jobs.values()].filter((j) => j.state !== "running");
  return { all: removable.length, done: removable.filter((j) => j.state === "done").length, running: running.size };
});
// mode: "all" — все, кроме идущих прямо сейчас; "done" — только готовые. Возвращает id убранных видео.
ipcMain.handle("jobs:clear", (_e, mode) => {
  const removable = [...jobs.values()].filter((j) => j.state !== "running");
  const targets = mode === "done" ? removable.filter((j) => j.state === "done") : removable;
  for (const job of targets) {
    job.controller.abort(); // видео в очереди — больше не запустится
    dropJob(job, true);
  }
  order = order.filter((id) => jobs.has(id));
  let kept = 0;
  for (const job of queue) if (jobs.has(job.id)) queue[kept++] = job;
  queue.length = kept;
  sortQueue();
  resetEmptyQueue();
  log.info("очередь", `очищено видео: ${targets.length}`);
  return targets.map((j) => j.id);
});
ipcMain.handle("shell:showItem", (_e, p) => shell.showItemInFolder(p));
// «Показать в папке» у видео в очереди — сам исходник (только видео из списка, по id)
ipcMain.handle("jobs:showSource", (_e, id) => {
  const job = jobs.get(id);
  if (job) shell.showItemInFolder(path.normalize(job.file));
});

// ---------- миниатюры видео ----------
// Как в проводнике: миниатюру даёт сама Windows (тем же механизмом, что и проводник, из её кэша — мгновенно).
// Делает её скрытый помощник в отдельном процессе (thumbs.js): Windows занимает поток, пока читает видео,
// и в самой программе окно стояло бы — на жёстком диске секундами на каждое видео.
// Не умеет (нет кодека, например HEVC без расширения) — кадр через ffmpeg. Не больше двух сразу, чтобы
// добавление папки из десятков видео не нагружало компьютер. Готовые хранит окно.
const thumbs = new Map(); // id → промис data:-адреса картинки (или null)
const thumbTurn = limiter(2);

async function makeThumb(job) {
  const release = await thumbTurn.acquire();
  try {
    if (shuttingDown || !jobs.has(job.id)) return null; // пока ждало очереди, видео убрали из списка
    const file = path.normalize(job.file); // Windows нужен путь с обратными слэшами
    const url = await windowsThumb(file);
    if (shuttingDown || !jobs.has(job.id)) return null;
    if (url) return url;
    const { duration } = await probe(file, undefined, 20_000).catch(() => ({ duration: 0 }));
    if (shuttingDown || !jobs.has(job.id)) return null;
    const jpeg = await grabFrame(file, duration);
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  } catch (e) {
    log.warn(`видео #${job.no}`, "миниатюра не получилась", e);
    return null;
  } finally {
    release();
  }
}
ipcMain.handle("jobs:thumb", (_e, id) => {
  const job = jobs.get(id);
  if (!job) return null;
  // Готовая картинка уже хранится в окне. В главном процессе объединяем только одновременные запросы.
  if (!thumbs.has(id)) thumbs.set(id, makeThumb(job).finally(() => thumbs.delete(id)));
  return thumbs.get(id);
});
// клик по миниатюре — открыть видео в плеере по умолчанию (только видео из списка, по id)
ipcMain.handle("jobs:openVideo", (_e, id) => {
  const job = jobs.get(id);
  if (job) shell.openPath(job.file);
});

// ---------- окно ----------
/**
 * Размер окна: как было при прошлом закрытии (если тот экран ещё подключён), иначе — крупное окно
 * по центру (1440×940, но не больше 90 % рабочей области экрана).
 */
function initialBounds() {
  const saved = loadWindowState();
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const area = screen.getDisplayMatching(saved).workArea;
    const visible = saved.x < area.x + area.width - 100 && saved.x + saved.width > area.x + 100
      && saved.y >= area.y - 10 && saved.y < area.y + area.height - 100;
    const { x, y, width, height } = saved;
    if (visible) return { bounds: { x, y, width, height }, maximized: Boolean(saved.maximized) };
  }
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1440, Math.round(area.width * 0.9));
  const height = Math.min(940, Math.round(area.height * 0.9));
  return { bounds: { width, height }, maximized: Boolean(saved?.maximized) };
}

function createWindow() {
  const { bounds, maximized } = initialBounds();
  win = new BrowserWindow({
    ...bounds,
    show: !hiddenTest,
    minWidth: 780,
    minHeight: 560,
    title: "Local VOT",
    icon: path.join(ROOT, "assets", "icon-512.png"),
    backgroundColor: "#0f1320",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, "src", "preload", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (hiddenTest && process.send) process.on("message", (msg) => {
    if (msg === "close" && !running.size && (!queue.length || (queuePaused && loadSettings().keepQueue))) win?.close();
  });
  if (maximized && !hiddenTest) win.maximize();
  win.loadFile(path.join(ROOT, "src", "renderer", "index.html"));
  // размер запоминаем до всех вопросов при закрытии; у развёрнутого окна — его обычный размер
  win.on("close", () => {
    if (!win.isMinimized()) saveWindowState({ ...win.getNormalBounds(), maximized: win.isMaximized() });
  });
  // брошенный в окно файл не должен открываться вместо интерфейса; внешние ссылки — в браузере
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  // при закрытии: спросить, если идёт перевод, и убрать копии с Диска
  let closing = false;
  win.on("close", async (e) => {
    const hasCopies = [...jobs.values()].some((j) => j.diskPath);
    // со «Сохранять список» — всегда через shutdown: он дописывает список (последние изменения ждут секунду)
    if (closing || quittingAfterShutdown || (!running.size && queue.length === 0 && !hasCopies && !loadSettings().keepQueue)) return;
    e.preventDefault();
    if (running.size || (queue.length && !(queuePaused && loadSettings().keepQueue))) {
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        buttons: ["Закрыть", "Остаться"],
        defaultId: 1,
        cancelId: 1,
        title: "Local VOT",
        message: queuePaused ? "Очередь на паузе. Закрыть приложение?" : "Идёт перевод. Закрыть приложение?",
        detail: loadSettings().keepQueue
          ? (queuePaused ? "Начатые переводы прервутся. При следующем запуске очередь останется на паузе."
            : "Перевод прервётся и продолжится при следующем запуске программы.")
          : "Перевод прервётся, загруженные копии будут удалены с Диска.",
      });
      if (response !== 0) return;
    }
    closing = true;
    win.setTitle(loadSettings().keepQueue ? "Local VOT — сохраняем список…" : "Local VOT — убираем файлы с Диска…");
    await shutdown();
    win.close();
  });
  win.on("focus", () => win.flashFrame(false)); // уведомление увидели — значок больше не мигает
  win.on("closed", () => { win = null; });
}

if (process.platform === "win32") app.setAppUserModelId(AUMID);
app.on("second-instance", () => {
  if (!win || hiddenTest) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
if (primary) app.whenReady().then(() => {
  log.info("запуск", `Local VOT ${app.getVersion()} (${isPortable() ? "портативная" : app.isPackaged ? "установленная" : "разработка"}), `
    + `Windows ${os.release()} ${process.arch}, Electron ${process.versions.electron}, ffmpeg встроенный`);
  // список прошлого запуска (настройка «Сохранять список видео») — до уборки: его кэш и копии на Диске остаются;
  // остальное во временной папке (и всё, если списка нет) — от прошлого запуска, в том числе аварийного
  const saved = loadSettings().keepQueue ? loadQueue() : null;
  if (saved?.jobs.length) restoreJobs(saved);
  cleanWorkRoot([...jobs.keys()]);
  createWindow();
  purgeLeftovers(); // копии восстановленных видео не трогает: они в jobs
});
app.on("before-quit", flushSettings);
app.on("will-quit", flushLog);
app.on("window-all-closed", () => app.quit());
