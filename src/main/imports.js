// Распознавание переводов без обращения к облаку.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { link, lstat, readdir, rename, unlink } from "node:fs/promises";
import { probe } from "./media.js";
import { limiter } from "./limit.js";

export const VIDEO_EXT = ["mp4", "mkv", "mov", "avi", "webm", "m4v", "wmv", "flv", "ts",
  "mpg", "mpeg", "m2ts", "mts", "3gp", "vob", "ogv"];
export const key = file => path.resolve(file).toLowerCase();
export const isVideo = file => VIDEO_EXT.includes(path.extname(file).slice(1).toLowerCase());
const byFileName = new Intl.Collator("ru", { numeric: true }).compare;
const scans = limiter(3);
const tag = / \[ru(?: живые)?(?:, голос)?\](?: \(\d+\))?$/i;
const languageTag = /(?:[._ -](?:ru|rus|russian|рус|русский|перевод)| \((?:ru|rus|перевод)\))$/i;
const audioExt = /\.(m4a|mp3|aac|ac3|eac3|dts|flac|wav|opus|ogg|mka)$/i;

export function trackChoice(tracks) {
  const original = t => /оригинал|original/i.test(t.title) && !/комментар|commentary/i.test(t.title);
  const russian = t => /^(ru|rus)$/i.test(t.lang) || /русск|russian|перевод|дубляж|озвучка/i.test(t.title);
  const dub = tracks.findIndex(t => russian(t) && !original(t));
  let track = tracks.findIndex(original);
  if (track < 0) track = tracks.findIndex(t => !russian(t) && t.lang && t.lang !== "und" && !/commentary|комментар/i.test(t.title));
  if (track < 0) track = tracks.findIndex(t => !russian(t));
  return { track: Math.max(0, track), dub };
}

export async function identity(file) {
  const stat = await lstat(file, { bigint: true }).catch(() => null);
  if (!stat?.isFile()) return null;
  return { file, bytes: Number(stat.size), stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` };
}

async function folder(dir, recursive) {
  const entries = await readdir(dir, { recursive, withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
}

function related(file) {
  const { dir, name, ext } = path.parse(file);
  const video = isVideo(file);
  if (!video && !audioExt.test(ext) && ext.toLowerCase() !== ".srt") return null;
  const local = tag.test(name);
  if (!local && (video || (!languageTag.test(name) && !audioExt.test(ext)))) return null;
  const base = name.replace(local ? tag : languageTag, "");
  const kind = video ? "saveVideo" : /\.srt$/i.test(ext) ? "saveSubs"
    : /, голос\]/i.test(name) && /\.mp3$/i.test(ext) ? "saveVoice" : "saveAudio";
  return { file, base: key(path.join(dir, base)), kind, unmarked: !local && !languageTag.test(name) };
}

export async function inspectFiles(paths, outputDir, known, notify, signal) {
  const sources = new Map(), neighbors = new Map(), dirs = new Set(), rejected = [];
  const duplicates = new Set(), results = new Map();
  let foldersEmpty = 0;
  function add(file) {
    const k = key(file);
    if (known.has(k)) { duplicates.add(known.get(k)); return; }
    if (sources.has(k)) sources.get(k).repeat = true;
    else sources.set(k, { file });
  }
  for (const p of paths) {
    signal.throwIfAborted();
    const st = await lstat(p).catch(() => null);
    if (st?.isDirectory()) {
      const files = await folder(p, true);
      const videos = files.filter(isVideo).sort(byFileName);
      if (!videos.length) foldersEmpty++;
      for (const f of files) neighbors.set(key(f), f);
      for (const f of videos) add(f);
    } else if (st?.isFile() && isVideo(p)) {
      add(p);
      dirs.add(path.dirname(p));
    } else rejected.push(p);
  }
  if (outputDir) dirs.add(outputDir);
  for (const dir of dirs) {
    if (!sources.size) break;
    for (const f of await folder(dir, false)) neighbors.set(key(f), f);
  }
  for (const f of neighbors.values()) {
    const r = related(f);
    if (!r) continue;
    if (!results.has(r.base)) results.set(r.base, []);
    results.get(r.base).push(r);
  }
  // Оригинал и его результат из одной папки — одно задание. У совпавших имён
  // из разных папок нельзя автоматически выбрать общий файл на замену.
  const paired = new Set(), owners = new Map();
  for (const item of sources.values()) {
    const { dir, name } = path.parse(item.file);
    item.name = name.replace(tag, "") || name;
    const bases = new Set([key(path.join(dir, item.name))]);
    if (outputDir) bases.add(key(path.join(outputDir, item.name)));
    item.matches = [...bases].flatMap(base => results.get(base) ?? []).filter(r => key(r.file) !== key(item.file));
    if (tag.test(name)) continue;
    const videos = item.matches.filter(r => r.kind === "saveVideo");
    for (const video of videos) {
      const k = key(video.file);
      owners.set(k, (owners.get(k) ?? 0) + 1);
      if (videos.length === 1) paired.add(k);
    }
  }
  for (const [k, n] of owners) if (n > 1) paired.delete(k);
  const items = [...sources.values()].filter(i => !paired.has(key(i.file)));
  const counts = new Map();
  for (const item of items) {
    for (const match of item.matches) counts.set(match.file, (counts.get(match.file) ?? 0) + 1);
  }
  let cursor = 0, done = 0;
  async function worker() {
    while (cursor < items.length) {
      const item = items[cursor++];
      const release = await scans.acquire(signal);
      try {
        signal.throwIfAborted();
        const source = await identity(item.file);
        item.bytes = source?.bytes ?? null;
        const info = await probe(item.file, signal, 15_000).catch(() => null);
        const tracks = info?.tracks ?? [];
        const { track, dub } = trackChoice(tracks);
        const tagged = tag.test(path.parse(item.file).name);
        const embedded = tracks.length > 1 && (dub >= 0 || tagged);
        const labels = new Set();
        if (embedded) labels.add("Встроенный перевод");
        else if (tagged) labels.add("Метка RU");
        else if (tracks.length > 1) labels.add("Несколько дорожек");
        else if (dub >= 0) labels.add("Русский звук");
        const targets = [], sidecars = [];
        if (tracks.length > 1 && source && info.videos === 1 && /\.(mkv|mp4|mov|m4v)$/i.test(item.file)) {
          targets.push({ ...source, kind: "saveVideo", embedded: true, dub: dub !== track ? dub : -1 });
        }
        for (const r of item.matches) {
          if (tagged && r.kind === "saveVideo") continue;
          if (r.kind === "saveVideo" && sources.has(key(r.file)) && !paired.has(key(r.file))) {
            labels.add("Проверьте соответствие версий");
            continue;
          }
          if (r.kind === "saveAudio" || r.kind === "saveVoice") {
            const audio = await probe(r.file, signal, 10_000).catch(() => null);
            if (r.unmarked && (!audio || trackChoice(audio.tracks).dub < 0)) continue;
            // Не прошедшие проверку файлы видны в списке, но не попадут в варианты замены.
            (item.nearby ??= []).push(r.file);
            if (!audio || audio.videos || audio.tracks.length !== 1 || (info && r.kind === "saveAudio" &&
              Math.abs(info.duration - audio.duration) > Math.max(3, info.duration * 0.03))) {
              labels.add("Проверьте соседний звук");
              continue;
            }
          }
          labels.add(({ saveVideo: "Видео с переводом", saveAudio: "Дорожка рядом", saveVoice: "Голос рядом", saveSubs: "Субтитры рядом" })[r.kind]);
          if (known.has(key(r.file)) || counts.get(r.file) > 1) continue;
          if (r.kind === "saveAudio" || r.kind === "saveVoice") {
            const old = await identity(r.file);
            if (info && old) sidecars.push({ ...old, kind: r.kind });
            continue;
          }
          if (item.matches.filter(other => other.kind === r.kind).length !== 1) continue;
          if (r.kind === "saveVideo") {
            if (embedded) continue;
            const prev = await probe(r.file, signal, 10_000).catch(() => null);
            if (!prev || prev.videos !== 1 || prev.tracks.length > 2 || prev.extra ||
              prev.subtitles > 1 || (info && Math.abs(prev.duration - info.duration) > Math.max(3, info.duration * 0.02))) continue;
            const idx = targets.findIndex(t => t.embedded);
            if (idx >= 0) targets.splice(idx, 1);
          }
          const old = await identity(r.file);
          if (old) targets.push({ ...old, kind: r.kind });
        }
        if (item.nearby?.length === 1 && sidecars.length) targets.push(sidecars.pop());
        if (!info) targets.length = 0;
        if (labels.size) item.review = { labels: [...labels], tracks, track, targets, stamp: source?.stamp,
          ...(sidecars.length && { sidecars: sidecars.sort((a, b) => byFileName(a.file, b.file)), sidecar: -1 }),
          duration: info?.duration, subtitles: info?.subtitles, extra: info?.extra, tagged,
          translated: item.matches.length > 0 || embedded || tagged || dub >= 0 };
        delete item.matches;
      } finally {
        release();
      }
      if (++done % 10 === 0 || done === items.length) notify(done, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  signal.throwIfAborted();
  return { items, duplicates, rejected, foldersEmpty };
}

// Индекс относится к проверенному списку конкретного видео. Ручной выбор разрешает
// заменить только один файл, даже если нашлись ещё встроенный звук или субтитры.
export function renewalTargets(review, track, dub, occupied, sidecar = -1) {
  if (sidecar !== -1) {
    const selected = Number.isInteger(sidecar) && review.sidecars?.[sidecar];
    if (!selected || !["saveAudio", "saveVoice"].includes(selected.kind) || occupied.has(key(selected.file))) return [];
    return [selected];
  }
  const targets = [];
  for (const t of review.targets) {
    if (t.embedded && dub === -1) continue;
    if (occupied.has(key(t.file))) return [];
    if (t.embedded && (!Number.isInteger(dub) || !review.tracks[dub] || dub === track)) return [];
    targets.push(t.embedded ? { ...t, dub } : t);
  }
  return targets;
}

const kindOf = file => isVideo(file) ? "saveVideo" : /\.m4a$/i.test(file) ? "saveAudio"
  : /\.mp3$/i.test(file) ? "saveVoice" : "saveSubs";

// Все новые результаты уже закрыты FFmpeg. До первой замены проверяем каждый из них.
// Если файл с момента выбора изменился, старую и новую версии оставляем раздельно.
export async function installRenewal(job, fresh, trash, signal) {
  const files = [...fresh];
  const plan = [];
  let warning = "";
  for (const target of job.renew ?? []) {
    const index = fresh.findIndex(f => kindOf(f) === target.kind);
    if (index < 0) {
      warning = "Часть прежних файлов оставлена. Для них нет нового результата.";
      continue;
    }
    const file = fresh[index];
    if (key(file) === key(target.file) || (!target.embedded && key(target.file) === key(job.file))) {
      throw new Error("Путь результата совпал с исходником. Замена отменена.");
    }
    const current = await identity(file);
    if (!current?.bytes) throw new Error("Новый файл пуст. Прежняя версия сохранена.");
    if (target.kind !== "saveSubs") {
      const info = await probe(file, signal);
      if (target.kind === "saveAudio" && job.duration && info.duration < job.duration * 0.97) {
        throw new Error("Новая дорожка короче исходника. Прежняя версия сохранена.");
      }
      if (target.kind === "saveVideo" && (!info.videos || info.tracks.length < 2 ||
        (job.duration && info.duration < job.duration * 0.97) ||
        (target.embedded && (info.tracks.length !== job.review.tracks.length ||
          info.subtitles < job.review.subtitles || info.extra < job.review.extra)))) {
        throw new Error("Новый файл не прошёл проверку дорожек или длительности. Прежняя версия сохранена.");
      }
    }
    const sameFormat = path.extname(file).toLowerCase() === path.extname(target.file).toLowerCase();
    if (target.embedded && (!sameFormat || target.dub === job.track || key(target.file) !== key(job.file))) {
      throw new Error("Нельзя заменять выбранный оригинал. Прежнее видео сохранено.");
    }
    plan.push({ target, file, index, sameFormat });
  }
  signal?.throwIfAborted();
  for (const { target, file, index, sameFormat } of plan) {
    if (signal?.aborted) { warning = "Замена оставшихся файлов отменена."; break; }
    try {
      if (!target.stamp || (await identity(target.file))?.stamp !== target.stamp) {
        warning = "Прежний файл изменён или перемещён. Новая версия сохранена отдельно.";
        continue;
      }
      if (signal?.aborted) { warning = "Замена отменена."; break; }
      if (!sameFormat) {
        await trash(target.file);
        continue;
      }
      // Жёсткая ссылка оставляет старую версию доступной до и после атомарной подмены.
      // Если диск не поддерживает такие ссылки, безопаснее оставить оба результата.
      const backup = path.join(path.dirname(target.file), `${path.parse(target.file).name.slice(0, 100)} (прежняя версия ${randomUUID()})${path.extname(file)}`);
      await link(target.file, backup);
      try {
        if ((await identity(backup))?.stamp !== target.stamp || (await identity(target.file))?.stamp !== target.stamp) {
          throw new Error("Файл изменился");
        }
        signal?.throwIfAborted();
        await rename(file, target.file);
      } catch (e) {
        if ((await identity(target.file))?.stamp === target.stamp) await unlink(backup).catch(() => {});
        throw e;
      }
      files[index] = target.file;
      await trash(backup).catch(() => { warning = "Прежняя версия осталась рядом с видео. Корзина недоступна."; });
    } catch {
      warning = "Не удалось заменить прежний файл. Новая версия сохранена отдельно.";
    }
  }
  return { files, warning };
}
