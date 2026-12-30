// Одно задание перевода: видео → облегчённая копия → Диск → перевод Яндекса →
// убрать файл с Диска → сохранить результат рядом с видео (или в выбранную папку).
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import * as disk from "./yadisk.js";
import { translate } from "./vot.js";
import { analyzeVoice, audioKbps, audioOffset, loudnessProfile, makeLight, mixAudio, mkvPlan, mux, replaceDub, probe, videoPlan } from "./media.js";
import { detectedName, langName, SOURCE_LANGS } from "./languages.js";
import { phaseEstimate } from "./estimate.js";
import { workRoot } from "./paths.js";
import { log } from "./log.js";
import { limiter, parallelJobsLimit, workPool } from "./limit.js";
import { loadSettings } from "./config.js";

// Работа с исходником на диске — облегчённая копия (перед отправкой в Яндекс) и сборка результата —
// идёт по настройке «Копия и сборка»: по N видео каждого вида сразу, копия и сборка друг друга не ждут.
// При «по одному» — всё строго по одному видео (для слабых компьютеров и обычных жёстких дисков: там диск
// мечется между многогигабайтными файлами, и вместе выходит медленнее, чем по очереди). Копия при этом
// идёт раньше сборки: она отправляет видео в Яндекс, где перевод ждёт минутами, — пусть ждёт пораньше.
export const diskJobsLimit = () => parallelJobsLimit(loadSettings().diskJobs);
const diskTurn = workPool((kind, busy) => {
  const n = diskJobsLimit();
  return n <= 1 ? !busy.light && !busy.save : (busy[kind] ?? 0) < n;
}, { light: 0, save: 1 });

/** Настройку «Копия и сборка» поменяли — пустить ожидающих, если теперь можно больше. */
export const wakeDiskTurn = () => diskTurn.wake();

// Место на Диске (Яндекс или Google) при нескольких загрузках сразу: свободное место видно только после того, как файл
// загружен, поэтому уже начатые загрузки «бронируют» свой объём, а проверка идёт по одной (spaceCheck),
// чтобы два видео не увидели одно и то же свободное место.
const spaceCheck = limiter(1);
const reservedByCloud = new Map();

// Диск отказал в загрузке из-за месячного лимита (см. uploadLimitError в yadisk.js) — остальные видео очереди
// с тем же входом сразу получают ту же ошибку, а не читают зря гигабайты на облегчённую копию. Ненадолго:
// 423 бывает и из-за техработ; вход в другой аккаунт (другой token) снимает сразу.
const UPLOAD_BLOCK_MS = 5 * 60_000;
let uploadBlock = null; // { token, until, error }

/**
 * Занять место в очереди на диск сразу при старте видео — в порядке списка. Если занимать его только
 * после чтения сведений о файле, первым к диску попадает видео, чей файл прочитался быстрее, а не первое
 * в списке. Возвращает «билет» — промис функции «освободить».
 */
export function reserveDiskTurn(signal, priority) {
  return diskTurn.acquire("light", signal, priority);
}

/** Дождаться очереди на диск (по билету или новой); пока ждём — подпись в шаге. Возвращает «освободить». */
async function waitDiskTurn(step, stepId, signal, ticket = null, priority = Infinity) {
  ticket ??= diskTurn.acquire(stepId, signal, priority);
  if (!ticket.granted) {
    step(stepId, { state: "active", detail: diskJobsLimit() <= 1 ? "Ждём очереди: диск занят другим видео"
      : `Ждём очереди: ${stepId === "light" ? "делаются копии других видео" : "собираются другие видео"}` });
  }
  return ticket;
}

export const STEPS = [
  { id: "light", title: "Облегчённая копия" },
  { id: "upload", title: "Загрузка в облако" },
  { id: "translate", title: "Перевод" },
  { id: "cleanup", title: "Закрытие ссылки" },
  { id: "save", title: "Сохранение результата" },
];

/** «имя [RU].mkv» → «имя [RU] (2).mkv», если такой файл уже есть. */
// Резервируем имя на самом диске. Между проверкой и запуском ffmpeg другой процесс
// или второе задание с таким же именем не должны занять этот путь.
async function freePath(p, signal) {
  const { dir, name, ext } = path.parse(p);
  for (let i = 1; ; i++) {
    signal?.throwIfAborted();
    const candidate = i === 1 ? p : path.join(dir, `${name} (${i})${ext}`);
    try {
      const file = await open(candidate, "wx");
      await file.close();
      return candidate;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

const fmtSec = (s) => (s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${String(s % 60).padStart(2, "0")} с`);
const MAX_DURATION_SEC = 4 * 3600; // предел переводчика Яндекса

/**
 * Копия на Диске живёт дольше одного перевода: job.diskPath сохраняется, чтобы «Перевести заново»
 * и смена голоса не грузили файл повторно. Убирает её main.js (при удалении из списка и выходе).
 *
 * Полученный перевод (дорожка и субтитры) тоже хранится — в job.translation, в папке кэша, —
 * чтобы «Пересобрать видео» (mode = "remux") собирало видео заново без запроса к Яндексу.
 *
 * @param job   { id, file, lively, lang, diskPath?, duration?, translation? } — дополняется здесь
 * @param emit  ({ step, state?: "active"|"done"|"error", progress?: 0..1, detail?: string }) — ход работы
 * @returns { outputs: string[], lively: boolean, lang: string } — созданные файлы, голос и язык перевода
 */
export async function runJob(job, { getOptions, token, store = null, mode = "translate", makeDiskRoom, lightTurn = null,
  listPosition = () => Infinity, freeSlot = () => {} }, emit, signal) {
  const { file } = job;
  // куда грузить копию — облако из clouds.js: { id, where, to, throttledBps, api, getToken } (по умолчанию Яндекс Диск).
  // Ключ входа облака берём заново перед каждым действием: у Google он живёт час, а видео может ждать очереди
  // и перевода дольше — со старым ключом не закрылась бы ссылка. token отдельно — вход в Яндекс: для живых
  // голосов (с другим облаком его может и не быть)
  const st = store ?? { id: "yandex", where: "на Яндекс Диске", to: "на Яндекс Диск", throttledBps: 130_000, api: disk,
    getToken: async () => token };
  const work = path.join(workRoot(), `${job.id}-${Date.now()}`);
  await mkdir(work, { recursive: true });
  const name = job.outputStem || path.parse(file).name;
  let current = null;
  const step = (stepId, patch = {}) => {
    current = stepId;
    emit({ step: stepId, ...patch });
  };

  let releaseDisk = null;
  try {
    let result, lively, lang;
    if (mode === "remux") {
      if (!job.translation || !existsSync(job.translation.audio)) {
        throw new Error("Готового перевода нет — нажмите «Перевести заново».");
      }
      ({ lively, lang } = job.translation);
      result = job.translation;
      emit({ step: "light", state: "done", detail: "" });
      emit({ step: "upload", state: "done", detail: "Не нужна" });
      emit({ step: "translate", state: "done", detail: "Берём уже полученный перевод — без запроса к Яндексу" });
      emit({ step: "cleanup", state: "done", detail: "" });
    } else {
      // шаг загрузки — с названием облака этого видео (по умолчанию в списке шагов — «Загрузка в облако»)
      emit({ step: "upload", title: `Загрузка ${st.to}` });
      if (job.diskPath) {
        emit({ step: "light", state: "done", detail: "" });
        emit({ step: "upload", state: "done", detail: `Файл уже ${st.where}` });
      } else {
        await uploadCopy(job, work, st, step, signal, makeDiskRoom, lightTurn);
      }
      let translationDetail;
      ({ result, lively, lang, translationDetail } = await translateOnce(job, work, st, token, step, emit, signal));
      // Пока новая дорожка не проверена, повтор должен запрашивать её заново,
      // а не сохранять прежний голос из кэша под видом нового.
      step("translate", { state: "active", detail: "Анализируем звук перевода", progress: null });
      job.translation = await keepTranslation(job, result, lively, lang, signal);
      step("translate", { state: "done", detail: translationDetail });
      // После получения перевода при перезапуске достаточно закончить сохранение.
      job.mode = "remux";
      result = job.translation;
    }

    signal?.throwIfAborted();
    // перевод получен — место в «Одновременно переводить» отдаём следующему видео: пусть уже готовит
    // копию и летит в Яндекс, пока это собирается (сборка в это число не входит)
    freeSlot();
    releaseDisk = await waitDiskTurn(step, "save", signal, null, listPosition);
    signal?.throwIfAborted();
    step("save", { state: "active", detail: "Проверяем место на диске" });
    // настройки сохранения и звука — на момент сохранения, а не старта: пока видео грузилось
    // и переводилось, их могли поменять
    const options = getOptions();
    // перевод уже получен и лежит в кэше — ошибка ничего не теряет: отметить нужное и «Пересобрать видео»
    if (!options.saveVideo && !options.saveAudio && !options.saveVoice && !(options.saveSubs && result.subs)) {
      throw new Error(options.saveSubs
        ? "Отмечены только субтитры, а Яндекс их не прислал — сохранять нечего. Перевод получен: отметьте в строке «Сохранить» у этого видео «Видео» или дорожку и нажмите «Пересобрать видео»."
        : "Для этого видео ничего не отмечено в «Сохранить». Перевод получен: отметьте нужное и нажмите «Пересобрать видео» — Яндекс заново не понадобится.");
    }
    const targets = job.renew ?? [];
    const target = kind => targets.find(t => t.kind === kind);
    const videoTarget = target("saveVideo");
    const embedded = videoTarget?.embedded && videoTarget.dub !== (job.track ?? 0);
    const outDir = options.outputDir || path.dirname(file);
    const destination = (kind, filename) => path.join(target(kind) ? path.dirname(target(kind).file) : outDir, filename);
    if (["saveVideo", "saveAudio", "saveVoice", "saveSubs"].some(k => options[k] && !target(k))) {
      await mkdir(outDir, { recursive: true });
    }
    const srcSize = options.saveVideo ? (await stat(file)).size : 0;
    // видео копируется без перекодирования — итог весит примерно как исходник
    const firstTarget = targets.find(t => options[t.kind]);
    const spaceDir = options.saveVideo ? (videoTarget && path.dirname(videoTarget.file)) : firstTarget && path.dirname(firstTarget.file);
    await ensureSpace(spaceDir || outDir, (options.saveVideo ? srcSize * 1.02 : 0) + 100 * MB,
      options.saveVideo ? "для видео с переводом" : "для файлов перевода");

    const outputs = [];
    const tag = lively ? "RU живые" : "RU";
    let pending = null; // файл, который пишется прямо сейчас, — при сбое или отмене удаляем
    let saveNote = "";
    const notes = []; // в каком формате сохранили и почему — в подпись шага
    // звук оригинала (кодек, битрейт, каналы): дорожку с переводом кодируем не хуже него
    const src = options.saveVideo || options.saveAudio ? await probe(file, signal, undefined, job.track) : {};
    signal?.throwIfAborted();
    const mixOpts = { ...options, track: job.track ?? 0, origLoudness: job.origLoudness ?? null, origProfile: job.origProfile ?? null,
      voiceAnalysis: result.analysis, origInfo: src.audio, origOffset: job.origOffset ?? 0 };
    const saveMix = (out, label) => retryMedia(step, "save", signal, (single) =>
      withSaveProgress(out, (single ? "Повтор · " : "") + label, null, step, (onP) =>
        mixAudio(origAudio(job), result.audio, out, { ...mixOpts, single }, job.duration, onP, signal)));
    try {
      // звуковую дорожку — первой: видео потом берёт её готовой, без второго кодирования того же звука
      let premixed = null;
      let voiceCodec = null; // чем закодирована дорожка с переводом — для подписи шага
      if (options.saveAudio) {
        // готовая звуковая дорожка: оригинал + перевод, как в видео, — для внешней дорожки в плеере;
        // звук оригинала — из копии, сделанной вместе с облегчённой (не читаем заново гигабайты видео)
        pending = await freePath(destination("saveAudio", `${name} [${tag}].m4a`), signal);
        const out = pending;
        const { autoGainDb } = await saveMix(out, options.saveVideo ? "1/2 · Звуковая дорожка" : "Звуковая дорожка");
        mixOpts.premixedGain = autoGainDb;
        saveNote = describeMix(options, autoGainDb);
        voiceCodec = "aac";
        outputs.push(pending);
        premixed = pending;
        pending = null;
      }
      if (options.saveVideo) {
        // формат исходника (если можно, иначе MKV) или выбранный MP4/MKV; не собралось — пробуем MKV
        const srcExt = path.extname(file).slice(1).toLowerCase();
        const wanted = videoTarget ? path.extname(videoTarget.file).slice(1).toLowerCase() : srcExt;
        let plan = videoPlan(wanted, src.audioCodec, videoTarget ? "source" : options.videoFormat ?? "source");
        log.info(`видео #${job.no}`, `сохранение видео: .${plan.ext}, перевод ${plan.voice} ${audioKbps(plan.voice, src.audio)} кбит/с, `
          + `оригинал ${plan.origCodec === "copy" ? "без пережатия" : plan.origCodec}${plan.reason ? `, MKV: ${plan.reason}` : ""}`
          + `${premixed ? ", звук из готовой .m4a" : ""}${options.fastAudio ? ", быстрое кодирование" : ""}`);
        // дорожку с переводом (AAC) — отдельно и на всех ядрах (encodeAac), из копии звука оригинала; видео потом
        // только складывается из готового, без кодирования. Без копии звука или с другим кодеком (AVI, WebM…) —
        // как раньше: сведение прямо при сборке видео
        if (!premixed && plan.voice === "aac" && (embedded || typeof origAudio(job) !== "string")) {
          const mix = path.join(work, "mix.m4a");
          mixOpts.premixedGain = (await saveMix(mix, "1/2 · Звук")).autoGainDb;
          premixed = mix;
        }
        const build = async (p) => {
          pending = await freePath(destination("saveVideo", `${name} [${tag}].${p.ext}`), signal);
          const out = pending;
          if (embedded) {
            if (!premixed || !src.tracks[videoTarget.dub]) throw new Error("Состав дорожек изменился. Добавьте видео заново.");
            return withSaveProgress(out, "2/2 · Обновляем перевод", srcSize, step, async onP => {
              await replaceDub(file, premixed, options.embedSubs ? result.subs : null, out, src, videoTarget.dub, p, onP, signal);
              return { autoGainDb: mixOpts.premixedGain };
            });
          }
          return withSaveProgress(out, premixed || options.saveAudio ? "2/2 · Видео" : "Видео", srcSize, step, (onP) =>
            mux(file, result.audio, options.embedSubs ? result.subs : null, out, { ...mixOpts, premixed }, job.duration, onP,
              signal, p));
        };
        let built;
        try {
          built = await build(plan);
        } catch (e) {
          if (signal?.aborted || embedded || !pending || plan.ext === "mkv" || e.code === "MEDIA_IO" || diskFullError(e)) throw e;
          log.warn(`видео #${job.no}`, `.${plan.ext} не собрался — повтор в MKV`, e);
          await rm(pending, { force: true });
          pending = null;
          plan = mkvPlan(`${plan.ext.toUpperCase()} не принял картинку или звук этого видео`);
          built = await build(plan);
        }
        saveNote = describeMix(options, built.autoGainDb);
        voiceCodec = plan.voice;
        const videoOut = pending;
        outputs.push(videoOut);
        pending = null;
        if (plan.reason) notes.push(`сохранено в MKV: ${plan.reason}`);
        // контейнер без встроенных субтитров — кладём их рядом с тем же именем: плееры подхватывают сами
        if (options.embedSubs && result.subs && !plan.subs) {
          pending = await freePath(videoOut.replace(/\.[^.\\/]+$/, ".srt"), signal);
          await copyFile(result.subs, pending);
          outputs.push(pending);
          pending = null;
          notes.push(`субтитры — файлом рядом: ${plan.ext.toUpperCase()} не умеет встроенные`);
        }
      }
      if (voiceCodec) {
        notes.unshift(`звук ${voiceCodec.toUpperCase()} ${audioKbps(voiceCodec, src.audio)} кбит/с`
          + (options.fastAudio && voiceCodec === "aac" ? ", быстрое кодирование" : ""));
      }
      if (options.saveVoice) {
        step("save", { detail: "Записываем голос перевода", progress: null });
        pending = await freePath(destination("saveVoice", `${name} [${tag}, голос].mp3`), signal);
        await copyFile(result.audio, pending);
        outputs.push(pending);
        pending = null;
      }
      // субтитры уже легли рядом с видео — второй такой же файл не нужен
      if (options.saveSubs && result.subs && !outputs.some((p) => p.toLowerCase().endsWith(".srt"))) {
        step("save", { detail: "Записываем субтитры", progress: null });
        pending = await freePath(destination("saveSubs", `${name} [RU].srt`), signal);
        await copyFile(result.subs, pending);
        outputs.push(pending);
      }
      pending = null;
    } catch (e) {
      if (pending) await rm(pending, { force: true }).catch(() => {});
      if (outputs.length) {
        // Например, дорожка уже готова, а на видео не хватило места.
        job.outputs = [...(job.outputs ?? []), ...outputs];
        job.outputBytes = undefined;
      }
      throw diskFullError(e) ?? e;
    }
    step("save", { state: targets.length ? "active" : "done", detail: [saveNote, ...notes].filter(Boolean).join(" · ") });
    return { outputs, lively, lang };
  } catch (e) {
    if (current) emit({ step: current, state: signal?.aborted ? "cancelled" : "error", detail: signal?.aborted ? "Отменено" : e.message });
    throw e;
  } finally {
    releaseDisk?.();
    rm(work, { recursive: true, force: true }).catch(() => {}); // не ждём: окно и очередь не должны стоять
  }
}

/** Папка, где хранится последний полученный перевод видео (для пересборки без Яндекса). */
export function translationCacheDir(jobId) {
  return path.join(workRoot(), "cache", jobId);
}

/** Звук оригинала без изменений — делается вместе с облегчённой копией; живёт, пока видео в списке. */
export function origAudioPath(jobId) {
  return path.join(workRoot(), "cache", `${jobId}-orig.mka`);
}

/** Профиль громкости оригинала — для списка, сохранённого между запусками (persist.js). */
export function profilePath(jobId) {
  return path.join(workRoot(), "cache", `${jobId}-profile.f32`);
}

/** Откуда брать звук оригинала: из сохранённой копии (с её задержкой), если она есть, иначе из самого видео. */
export function origAudio(job) {
  const p = origAudioPath(job.id);
  return existsSync(p) ? { path: p, offset: job.origOffset ?? 0 } : job.file;
}

/**
 * Переносит дорожку и субтитры из временной папки в кэш задания (прежний перевод заменяется)
 * и один раз разбирает дорожку — громкость и места речи — для сборки и предпрослушивания.
 */
async function keepTranslation(job, result, lively, lang, signal) {
  const dir = translationCacheDir(job.id);
  const analysis = await analyzeVoice(result.audio, signal);
  signal?.throwIfAborted();
  await mkdir(dir, { recursive: true });
  const stem = path.basename(path.dirname(result.audio));
  const audio = path.join(dir, `${stem}.ru.mp3`);
  const subs = result.subs ? path.join(dir, `${stem}.ru.srt`) : null;
  // Обе папки на одном диске. Прежняя дорожка остаётся рабочей до успешного переноса.
  await rename(result.audio, audio);
  if (subs) {
    try { await rename(result.subs, subs); }
    catch (e) {
      await rm(audio, { force: true }).catch(() => {});
      throw e;
    }
  }
  for (const old of [job.translation?.audio, job.translation?.subs]) {
    if (old && path.dirname(old) === dir && old !== audio && old !== subs) rm(old, { force: true }).catch(() => {});
  }
  return { audio, subs, subsCount: result.subsCount, lively, lang, analysis };
}

/**
 * Запись файла с прогрессом: проценты — по времени ffmpeg (run получает onProgress),
 * записанный объём и скорость — по размеру файла. expectedBytes — ориентир итогового размера;
 * null — объём не показываем: звук на всех ядрах (encodeAac) пишется кусками во временную папку,
 * а сам файл появляется только в конце.
 * Скорость — средняя с начала записи: ffmpeg пишет рывками (секунды почти ничего, потом сотни МБ разом —
 * замерено), и скорость «за последнюю секунду» прыгала до «0.0 МБ/с».
 */
async function withSaveProgress(out, label, expectedBytes, step, run) {
  const t0 = Date.now();
  let p = 0;
  const estimate = phaseEstimate();
  let lastBytes = 0;
  // размер файла узнаём асинхронно: на занятом записью жёстком диске ответ может идти долго,
  // а программа в это время не должна стоять
  let asking = false;
  let finished = false; // запись закончилась — запоздалый ответ не должен затереть итоговую подпись шага
  const tick = async () => {
    if (asking) return;
    asking = true;
    const bytes = expectedBytes === null ? 0 : (await stat(out).catch(() => null))?.size ?? lastBytes;
    asking = false;
    if (finished) return;
    lastBytes = bytes;
    const elapsed = (Date.now() - t0) / 1000;
    const speed = bytes / Math.max(0.001, elapsed);
    const { progress, eta } = estimate(p);
    step("save", {
      progress,
      detail: [`${label} · ${Math.floor(progress * 100)}%`,
        expectedBytes === null ? "" : `${size(bytes)} из ~${size(expectedBytes)}`,
        expectedBytes === null || elapsed < 3 ? "" : `${(speed / MB).toFixed(speed < 10 * MB ? 1 : 0)} МБ/с`,
        progress >= 0.97 ? "Завершаем запись" : eta !== null ? `до конца этапа ~${fmtSec(eta)}` : `прошло ${fmtSec(Math.floor(elapsed))}`].filter(Boolean).join(" · "),
    });
  };
  const timer = setInterval(tick, 400);
  try {
    step("save", { progress: 0, detail: `${label} · подготовка` });
    return await run((x) => { p = x; });
  } finally {
    finished = true;
    clearInterval(timer);
  }
}

/** Как сведён звук — одной строкой для карточки (и для предпрослушивания). */
export function describeMix(options, autoGainDb) {
  const orig = Number(options.originalVolume);
  const parts = [options.mixMode === "constant"
    ? `Оригинал ${orig}% постоянно`
    : orig >= 100 ? "Оригинал не приглушён" : `Оригинал ${orig}% под переводом`];
  parts.push(`перевод ${Math.round(options.voiceGain * 100)}%`);
  if (autoGainDb !== null && autoGainDb !== undefined) {
    parts.push(`подстроен под оригинал: ${autoGainDb > 0 ? "+" : ""}${autoGainDb.toFixed(1)} дБ`);
  }
  return parts.join(" · ");
}

const MB = 1024 * 1024;
const GB = 1024 * MB;
const size = (b) => (b >= GB ? `${(b / GB).toFixed(1)} ГБ` : `${Math.round(b / MB)} МБ`);

async function freeBytes(dir) {
  try {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity; // не узнали — не мешаем, при нехватке сработает diskFullError
  }
}

/** Заранее проверяет место, чтобы не упасть посреди многогигабайтной записи. */
async function ensureSpace(dir, needed, what) {
  const free = await freeBytes(dir);
  if (free >= needed) return;
  throw new Error(`Не хватает места на диске ${path.parse(path.resolve(dir)).root}: ${what} нужно ~${size(needed)}, `
    + `свободно ${size(free)}. Выберите другую папку в настройках «Куда» или освободите место.`);
}

/** Ошибка «кончилось место» посреди записи → понятное сообщение (иначе null). */
function diskFullError(e) {
  if (!/ENOSPC|No space left|not enough space|недостаточно места/i.test(`${e.code ?? ""} ${e.message}`)) return null;
  return new Error("На диске закончилось место во время сохранения. Недособранный файл удалён. "
    + "Выберите папку на другом диске в настройках «Куда» или освободите место. Если перевод получен, нажмите «Пересобрать видео».");
}

// Один локальный повтор с меньшей нагрузкой. Не повторяем отмену, ошибки места или доступа.
async function retryMedia(step, phase, signal, run) {
  try {
    return await run(false);
  } catch (e) {
    if (signal?.aborted || e.code !== "FFMPEG" || diskFullError(e)) throw e;
    log.warn("ffmpeg", "Сбой обработки звука, повтор одним процессом", e);
    step(phase, { detail: "Сбой FFmpeg · повтор с меньшей нагрузкой", progress: null });
    await new Promise((resolve) => setTimeout(resolve, 600));
    signal?.throwIfAborted();
    return run(true);
  }
}

/** Облегчённая копия и загрузка её на Диск (st — см. runJob); заполняет job.diskPath и job.duration. */
async function uploadCopy(job, work, st, step, signal, makeDiskRoom = null, lightTurn = null) {
  let token = await st.getToken();
  if (uploadBlock?.token === token && Date.now() < uploadBlock.until) {
    step("upload", { state: "active", detail: "" });
    throw uploadBlock.error;
  }
  const light = path.join(work, "light.mp4");
  const origOut = origAudioPath(job.id);
  const releaseDisk = await waitDiskTurn(step, "light", signal, lightTurn);
  let writing = false;
  try {
    step("light", { state: "active", detail: "Проверяем видео" });
    const { duration, audioCopyable, start, audio } = await probe(job.file, signal, undefined, job.track);
    job.duration = duration;
    // переводчик Яндекса берёт видео не длиннее 4 часов (выяснил пользователь, 15.10) — не тратим чтение
    // исходника и месячный лимит загрузки Диска на то, что всё равно не переведётся
    if (duration > MAX_DURATION_SEC) {
      const len = `${Math.floor(duration / 3600)} ч ${Math.round((duration % 3600) / 60)} мин`;
      throw new Error(`Видео длиннее 4 часов (${len}) — переводчик Яндекса такие не берёт. `
        + "Можно разрезать его на части и перевести каждую.");
    }
    log.info(`видео #${job.no}`, `исходник: ${Math.round(duration)} с, ${size((await stat(job.file)).size)}, `
      + `звук ${audio.codec} ${audio.kbps ?? "?"} кбит/с ${audio.channels} кан.`);
    // облегчённая копия ≈ звук + чёрный кадр: ~20–40 КБ на секунду видео; копия звука оригинала — столько же
    await ensureSpace(work, duration * 80_000 + 50 * MB, "для временной облегчённой копии");
    await mkdir(path.dirname(origOut), { recursive: true });
    // задержка звука относительно картинки (читает только начало файла): копия звука её теряет — облегчённая
    // копия и сведение возвращают её сами
    job.origOffset = await audioOffset(job.file, start, signal, undefined, job.track);
    writing = true;
    await retryMedia(step, "light", signal, (single) =>
      makeLight(job.file, light, duration, (p, label = "Готовим копию") => step("light", {
        progress: p, detail: `${single ? "Повтор · " : ""}${label} · ${Math.floor(p * 100)}%`,
      }), signal, { track: job.track ?? 0, copyAudio: audioCopyable, origOut, audio, origOffset: job.origOffset, single }));
  } catch (e) {
    if (writing) await rm(origOut, { force: true }).catch(() => {});
    throw diskFullError(e) ?? e;
  } finally {
    releaseDisk(); // исходник прочитан — диск свободен для следующего видео
  }
  // громкость оригинала меряем по копии его звука без изменений (в облегчённой копии он сжат для Яндекса):
  // читать её — секунды, в отличие от многогигабайтного исходника; нужна для автоподстройки громкости
  // перевода — и общая, и во времени (подстройка смотрит, насколько громок оригинал там, где звучит перевод)
  step("light", { progress: null, detail: "Измеряем громкость" });
  const profile = await loudnessProfile(origOut, signal);
  await rm(profilePath(job.id), { force: true }).catch(() => {}); // сохранённый для списка профиль прежней копии устарел
  job.origProfile = profile;
  job.origLoudness = job.origProfile?.integrated ?? null;
  step("light", { state: "done", detail: job.origLoudness !== null ? `Громкость оригинала ${job.origLoudness.toFixed(1)} LUFS` : "" });

  step("upload", { state: "active", detail: `Проверяем место ${st.where}` });
  token = await st.getToken(); // копия могла делаться долго (очередь к диску) — ключ свежий
  const lightSize = (await stat(light)).size;
  const need = lightSize + 10 * MB;
  const releaseCheck = await spaceCheck.acquire(signal);
  const reservedOnDisk = () => reservedByCloud.get(st.id) ?? 0;
  try {
    const available = async () => (await st.api.freeSpace(token, signal).catch(() => Infinity)) - reservedOnDisk();
    let free = await available();
    signal?.throwIfAborted();
    // не хватает — убираем копии видео, которые сейчас не переводятся (нужны только для «Перевести заново»)
    if (free < need && makeDiskRoom && (await makeDiskRoom()) > 0) {
      step("upload", { detail: "Освободили место: убрали с Диска копии готовых видео" });
      free = await available();
    }
    if (free < need) {
      throw new Error(`${st.where[0].toUpperCase()}${st.where.slice(1)} не хватает места: нужно ~${size(need)}, свободно ${size(Math.max(0, free))}`
        + (reservedOnDisk() ? ` (ещё ${size(reservedOnDisk())} сейчас загружают другие видео)` : "") + ". "
        + "Освободите место на Диске (и очистите его Корзину) или уменьшите «Одновременно переводить» "
        + "и нажмите «Попробовать снова».");
    }
    reservedByCloud.set(st.id, reservedOnDisk() + lightSize); // до конца загрузки это место занято нами
  } finally {
    releaseCheck();
  }
  // Обычно загрузка идёт на полной скорости (см. UPLOAD_LINK_HEADERS в yadisk.js) — показываем
  // отправленные байты и скорость. Если Яндекс всё же ограничит скорость (~127 КБ/с), байты уйдут
  // в буфер сети за секунды, а сервер будет принимать файл минутами — тогда фаза «ожидания»
  // с оценкой по этой скорости. У Google Диска такого ограничения нет — там просто ждём ответа.
  const t0 = Date.now();
  let attemptStart = t0;
  let lastSent = 0;
  let timer = null;
  const waiting = () => {
    const elapsed = (Date.now() - attemptStart) / 1000;
    // облако без ограничения скорости (throttledBps нет) — просто ждём ответа, без оценки
    const expectedSec = st.throttledBps ? lightSize / st.throttledBps : Infinity;
    const left = st.throttledBps ? Math.max(0, Math.ceil(expectedSec - elapsed)) : 0;
    step("upload", {
      progress: Math.min(0.99, Math.max(0.95, elapsed / expectedSec)),
      detail: `Облако принимает файл · ` + (left > 0 ? `осталось ~${fmtSec(left)}` : "почти готово"),
    });
  };
  step("upload", { progress: 0, detail: `0 из ${size(lightSize)}` });
  try {
    job.diskPath = await st.api.upload(token, light, ({ phase, sent }) => {
      if (phase === "sending") {
        if (timer) { clearInterval(timer); timer = null; }
        if (sent <= lastSent) attemptStart = Date.now();
        lastSent = sent;
        const sec = (Date.now() - attemptStart) / 1000;
        step("upload", { progress: 0.95 * sent / lightSize, detail: `${size(sent)} из ${size(lightSize)}` + (sec >= 1 ? ` · ${(sent / MB / sec).toFixed(1)} МБ/с` : "") });
      } else if (!timer) {
        timer = setInterval(waiting, 1000);
      }
    }, signal);
  } catch (e) {
    if (e.code === "UPLOAD_LIMIT") uploadBlock = { token, until: Date.now() + UPLOAD_BLOCK_MS, error: e };
    throw e;
  } finally {
    clearInterval(timer);
    reservedByCloud.set(st.id, reservedOnDisk() - lightSize); // загружено (или не вышло) — теперь это видно в свободном месте Диска
    // копия больше не нужна (громкость уже измерена; повторная попытка сделает свою), а видео может
    // ещё долго ждать перевода и сборки — не держим её во временной папке
    rm(light, { force: true }).catch(() => {});
  }
  step("upload", { state: "done", detail: `${size(lightSize)} за ${fmtSec(Math.round((Date.now() - t0) / 1000))}` });
}

/**
 * Один запрос перевода. Каждый раз — новая публичная ссылка: Яндекс кэширует перевод по ссылке
 * (bypassCache не помогает), а после переопубликации Диск выдаёт новую, и перевод делается заново.
 */
async function translateOnce(job, work, st, token, step, emit, signal) {
  let lastStatus = "";
  const onStatus = (msg, progress = null) => {
    if (progress === null && msg !== lastStatus) log.info(`видео #${job.no}`, `Яндекс: ${msg}`);
    lastStatus = msg;
    step("translate", { detail: msg, progress, immediate: progress === 1 });
  };
  const base = path.join(work, "yandex");
  let lively = Boolean(job.lively);
  let lang = job.lang || "auto";
  // живые голоса Яндекс даёт только вошедшим в Яндекс (проверено 18.10: без входа — «нужна авторизация»);
  // с Google Диском входа может и не быть — тогда обычными голосами, с тем же языком. Видео остаётся с пометкой
  // «живые» — после входа его можно пересоздать живыми голосами
  const noVoiceLogin = lively && !token;
  if (noVoiceLogin) {
    lively = false;
    log.info(`видео #${job.no}`, "живые голоса — только со входом в Яндекс; переводим обычными");
  }
  let result;
  try {
    step("translate", { state: "active", detail: "Открываем доступ к файлу" });
    await st.api.unpublish(await st.getToken(), job.diskPath).catch(() => {}); // вдруг осталась открытой с прошлого раза
    let url;
    try {
      url = await st.api.publish(await st.getToken(), job.diskPath, signal);
    } catch (e) {
      if (/\(404\)|не найден/i.test(e.message)) {
        job.diskPath = null; // копию удалили с Диска вручную — в следующий раз загрузим заново
        throw new Error("Копия пропала с Диска — нажмите «Перевести заново», файл загрузится ещё раз");
      }
      throw e;
    }
    // Яндекс назвал другой язык речи ещё до конца перевода (LANG_MISMATCH из vot.js) — дальше как с готовым
    // переводом на этом языке. Ниже одна попытка с уточнённым языком для живых голосов.
    const attempt = (opts) => translate(url, job.duration, base, onStatus, signal, opts).catch((e) => {
      if (e.code !== "LANG_MISMATCH") throw e;
      log.info(`видео #${job.no}`, `Яндекс назвал язык речи до конца перевода: ${e.detectedLang}`);
      return { early: true, detectedLang: e.detectedLang };
    });
    const request = async () => {
      try {
        return await attempt({ lively, token, lang });
      } catch (e) {
        if (!lively || signal?.aborted || e.code === "DOWNLOAD" || /нет речи|больше часа/i.test(e.message)) throw e;
        log.warn(`видео #${job.no}`, "живые голоса не получились — обычными", e);
        onStatus("Живые голоса недоступны, пробуем обычные");
        return attempt({ lang });
      }
    };
    result = await request();
    if (result.detectedLang === "ru") throw new Error("В видео русская речь — переводить на русский нечего.");
    if (job.lively && lang !== "auto" && result.detectedLang && result.detectedLang !== lang) {
      // Для обнаруженного языка снова просим живой голос. Одна коррекция исключает цикл.
      lang = SOURCE_LANGS.some((l) => l.code === result.detectedLang) ? result.detectedLang : "auto";
      onStatus(`Яндекс определил язык · ${detectedName(result.detectedLang)}. Уточняем перевод`);
      job.lang = lang;
      emit({ step: "translate", lively: job.lively, lang });
      result = await request();
    }
    checkLanguage(lang, result.detectedLang);
    if (result.early) throw new Error("Яндекс не подтвердил язык речи. Выберите язык видео вручную.");
    lively = Boolean(result.lively);
    log.info(`видео #${job.no}`, `перевод получен: живые голоса ${lively ? "да" : "нет"}, язык ${result.detectedLang || lang}`);
    const langText = lang === "auto"
      ? `${result.detectedLang ? detectedName(result.detectedLang) : "язык не определён"} (автоопределение)`
      : langName(lang).toLowerCase();
    const translationDetail = [lively ? "Живые голоса" : noVoiceLogin ? "Обычные голоса (для живых войдите в Яндекс)" : job.lively ? "Обычные голоса (Яндекс не вернул живые)" : "Обычные голоса", langText,
        result.subsCount ? `${result.subsCount} строк субтитров` : ""].filter(Boolean).join(" · ");
    return { result, lively, lang, translationDetail };
  } finally {
    // что бы ни случилось — не оставляем файл висеть по открытой ссылке
    if (job.diskPath) {
      emit({ step: "cleanup", state: "active", detail: "" });
      // перевод мог идти почти час — ключ входа свежий, иначе ссылка осталась бы открытой
      await st.getToken().then((t) => st.api.unpublish(t, job.diskPath))
        .then(() => emit({ step: "cleanup", state: "done", detail: `Ссылка закрыта · копия ${st.where}, пока видео в списке` }))
        .catch((e) => emit({ step: "cleanup", state: "error", detail: `Не удалось закрыть ссылку: ${e.message}` }));
    }
  }
}

/**
 * Яндекс не отказывает, если язык указан неверно, — «переводит» чужую речь, получается мусор.
 * Но в ответе остаётся след: при верном языке поле language пустое, при неверном — там язык,
 * который Яндекс нашёл сам (проверено на русской речи с пометкой «английский»: вернул it,
 * то есть само определение неточное, но несовпадение видно надёжно).
 */
function checkLanguage(lang, detected) {
  if (lang === "auto") {
    if (detected === "ru") throw new Error("В видео русская речь — переводить на русский нечего.");
    return;
  }
  if (!detected || detected === lang) return;
  throw new Error(`Речь в видео не похожа на ${langName(lang).toLowerCase()}. `
    + "Выберите другой язык или «Автоопределение» и нажмите «Перевести заново».");
}
