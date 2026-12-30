// Список видео между запусками (настройка «Сохранять список видео между запусками», keepQueue).
// Хранится в папке данных программы (queue.json): у каждого видео — состояние, голос и язык, что сохранять,
// звук, готовые файлы, шаги карточки, копия на Диске и полученный перевод (сами файлы перевода — в кэше
// временной папки, при запуске он не чистится). Недоделанные видео при следующем запуске продолжаются.
import { app } from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const VERSION = 1;
const queueFile = () => path.join(app.getPath("userData"), "queue.json");

// что из задания сохраняется как есть (остальное — controller, mode, replace — живёт только в этом запуске)
const FIELDS = ["id", "no", "file", "name", "bytes", "lively", "lang", "diskPath", "duration", "voiceUsed", "langUsed", "outputs",
  "save", "sound", "savedSound", "origOffset", "origLoudness", "steps", "error",
  "track", "review", "renew", "outputStem", "mode", "replace"]; // mode/replace — у прерванных: пересборка продолжится пересборкой, а не новым переводом

/**
 * Задание → запись в файл. Идущие и ждущие очереди сохраняются как «в очереди» — при следующем запуске
 * продолжатся. Профиль громкости (тысячи чисел) — отдельным файлом profileFile, в JSON только его путь.
 */
const savedProfiles = new WeakMap();
export function serializeJob(job, profileFile) {
  const rec = {};
  for (const key of FIELDS) rec[key] = job[key] ?? null;
  rec.state = ["queued", "running"].includes(job.state) || job.resume ? "queued" : job.state;
  if (job.resume && job.resumeMode) rec.mode = job.resumeMode;
  rec.translation = job.translation ?? null;
  if (job.origProfile && profileFile) {
    rec.origProfile = { integrated: job.origProfile.integrated, step: job.origProfile.step, file: profileFile };
    Object.defineProperty(rec, "profileData", { value: job.origProfile });
  }
  return rec;
}

/** Запись → задание (без controller — его заводит main). Пропавшие файлы перевода — перевода нет. */
export function deserializeJob(rec) {
  const job = { ...rec };
  const t = rec.translation;
  if (t && !(t.audio && existsSync(t.audio))) job.translation = null;
  else if (t?.subs && !existsSync(t.subs)) job.translation = { ...t, subs: null };
  job.origProfile = null;
  const p = rec.origProfile;
  if (p?.file) {
    try {
      const buf = readFileSync(p.file);
      if (buf.length && buf.length % Float32Array.BYTES_PER_ELEMENT === 0) {
        job.origProfile = { integrated: p.integrated, step: p.step,
          m: buf.byteOffset % 4 === 0 ? new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4)
            : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)) };
        savedProfiles.set(job.origProfile, p.file);
      }
    } catch { /* повреждение кэша одного видео не должно лишить пользователя всей очереди */ }
  }
  // копии нет на Диске, перевода нет — значит, и делать с видео нечего, кроме как начать заново
  if (job.state === "done" && !job.translation && !job.outputs?.length) job.state = "idle";
  return job;
}

/** Сохранённый список: { jobs, order } или null (нет файла, испорчен, другая версия). */
export function loadQueue() {
  try {
    const data = JSON.parse(readFileSync(queueFile(), "utf8"));
    if (data?.version !== VERSION || !Array.isArray(data.jobs)) return null;
    const jobs = [];
    for (const rec of data.jobs) {
      if (!rec || typeof rec.id !== "string" || !rec.id || /[\\/:]/.test(rec.id) || rec.id === "." || rec.id === "..") continue;
      jobs.push(deserializeJob(rec));
    }
    return { ...(data.paused === true && { paused: true }), jobs, order: Array.isArray(data.order) ? data.order : [] };
  } catch {
    return null;
  }
}

/** Записать список целиком: во временный файл, потом подменить — при сбое посреди записи старый цел. */
export async function saveQueue(records, order, paused = false) {
  const target = queueFile();
  const tmp = `${target}.tmp`;
  // Пишем небольшими порциями. Даже при длинных переводах не держим второй полный JSON в памяти.
  const handle = await open(tmp, "w");
  try {
    try {
      let chunk = `{"version":${VERSION},"paused":${Boolean(paused)},"jobs":[`;
      for (const [i, rec] of records.entries()) {
        const profile = rec.profileData;
        const file = rec.origProfile?.file;
        if (profile && file && savedProfiles.get(profile) !== file) {
          try {
            await writeFile(file, profile.m);
            savedProfiles.set(profile, file);
          } catch {
            rec.origProfile = null;
          }
        }
        chunk += (i ? "," : "") + JSON.stringify(rec);
        if (chunk.length >= 256 * 1024 || i % 128 === 127) {
          await handle.writeFile(chunk);
          chunk = "";
        }
      }
      await handle.writeFile(chunk + `],"order":${JSON.stringify(order)}}`);
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export function removeQueueFile() {
  try {
    writeFileSync(queueFile(), JSON.stringify({ version: VERSION, jobs: [], order: [] }));
  } catch { /* нет доступа — не страшно, список и так пуст */ }
}
