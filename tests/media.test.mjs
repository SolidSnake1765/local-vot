// Звук и облегчённая копия на настоящем ffmpeg (vendor/ffmpeg): тестовый звук — тишина с короткими
// «щелчками» в известные моменты. Проверяем, что после сведения и сжатия (в том числе кусками на всех ядрах)
// каждый щелчок на своём месте, лишних звуков нет (неудачный стык кусков слышен в тишине), задержка звука
// оригинала ставится точно, а облегчённая копия держит звук там же, где он в видео.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const media = await import("../src/main/media.js");
const FFMPEG = new URL("../vendor/ffmpeg/ffmpeg.exe", import.meta.url);
const skip = !existsSync(FFMPEG) && "нет vendor/ffmpeg/ffmpeg.exe (scripts/build-ffmpeg.sh)";
const dir = path.join(os.tmpdir(), `local-vot-test-media-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
media.setTempDir(path.join(dir, "tmp"));

const DURATION = 200; // больше 180 с — сжатие идёт кусками на всех ядрах
const ORIG_AT = Array.from({ length: 28 }, (_, i) => 3 + i * 7); // 3, 10, 17 … 192
const VOICE_AT = ORIG_AT.map((t) => t + 3.5);

/** WAV 16 бит: тишина и тон 1 кГц по 0,3 с в моменты at (короче 0,1 с анализ перевода фразой не считает). */
function wav(file, rate, channels, at) {
  const n = DURATION * rate;
  const data = Buffer.alloc(n * channels * 2);
  for (const t of at) {
    const s0 = Math.round(t * rate);
    for (let i = 0; i < rate * 0.3; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * 1000 * i) / rate) * 16000);
      for (let c = 0; c < channels; c++) data.writeInt16LE(v, ((s0 + i) * channels + c) * 2);
    }
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([h, data]));
  return file;
}

const ff = (args) => new Promise((resolve, reject) => {
  const p = spawn(FFMPEG.pathname.replace(/^\/(\w:)/, "$1").replaceAll("%20", " "), ["-hide_banner", "-nostdin", "-y", ...args], { windowsHide: true });
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  p.on("close", (code) => (code ? reject(new Error(err.slice(-500))) : resolve(err)));
});

/** Где начинается звук (конец каждой тишины), с — по звуку файла с учётом его меток времени. */
async function sounds(file, stream = "0:a:0") {
  const log = await ff(["-i", file, "-map", stream, "-af", "silencedetect=noise=-45dB:d=0.5", "-f", "null", "-"]);
  // конец файла silencedetect тоже отмечает концом тишины — это не звук
  return [...log.matchAll(/silence_end: (-?[\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t < DURATION - 0.1);
}

/** Каждый ожидаемый момент найден (±tol с) и лишнего ничего нет. */
function assertAt(found, expected, tol = 0.006, what = "") {
  const missing = expected.filter((t) => !found.some((f) => Math.abs(f - t) <= tol));
  const extra = found.filter((f) => !expected.some((t) => Math.abs(f - t) <= tol));
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, `${what}: найдено ${found.map((x) => x.toFixed(3)).join(", ")}`);
}

const orig = wav(path.join(dir, "orig.wav"), 48000, 2, ORIG_AT);
const voice = wav(path.join(dir, "voice.wav"), 24000, 1, VOICE_AT);
const opts = (extra) => ({ voiceGain: 1, originalVolume: 100, mixMode: "duck", autoLevel: false,
  origInfo: { codec: "aac", kbps: 256, channels: 2 }, ...extra });

test("ffmpeg — с приоритетом ниже обычного: окно программы не подвисает, пока кодирование занимает все ядра", { skip }, async () => {
  const exe = FFMPEG.pathname.replace(/^\/(\w:)/, "$1").replaceAll("%20", " ");
  const p = media.spawnBelowNormal(exe, ["-hide_banner", "-nostdin", "-f", "lavfi", "-i", "anullsrc", "-t", "60", "-f", "null", "-"],
    { windowsHide: true });
  try {
    assert.equal(os.getPriority(p.pid), os.constants.priority.PRIORITY_BELOW_NORMAL);
  } finally {
    p.kill();
  }
});

// «Проверяем видео» на недокачанном торренте висело, и «Отменить» не помогала (пользователь, 16.10). Канал, в который
// никто не пишет, — то же самое для ffmpeg: открыл и ждёт данных бесконечно
test("файл, который не читается: проверка видео останавливается по отмене и по времени", { skip }, async () => {
  const pipe = `\\\\.\\pipe\\local-vot-test-${process.pid}`;
  const server = net.createServer(() => {}); // соединение принимаем и молчим
  await new Promise((r) => server.listen(pipe, r));
  try {
    for (const [what, run] of [["сведения", (s, t) => media.probe(pipe, s, t)], ["задержка звука", (s, t) => media.audioOffset(pipe, 0, s, t)]]) {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 300);
      let t = Date.now();
      await assert.rejects(run(stop.signal), /Отменено/, `${what}: отмена`);
      assert.ok(Date.now() - t < 3000, `${what}: отмена сразу, а не через ${Date.now() - t} мс`);
      t = Date.now();
      await assert.rejects(run(undefined, 1000), /не читается.*не докачано/, `${what}: по времени`);
      assert.ok(Date.now() - t < 4000, `${what}: по времени — ${Date.now() - t} мс`);
    }
  } finally {
    server.close();
  }
});

test("дорожка с переводом кусками на всех ядрах: всё на месте, стыков не слышно", { skip }, async () => {
  const analysis = await media.analyzeVoice(voice);
  assert.equal(analysis.segments.length, VOICE_AT.length, "фразы перевода найдены");
  assertAt(analysis.segments.map(([a]) => a), VOICE_AT, 0.001, "начало фраз");
  assertAt(analysis.segments.map(([, b]) => b), VOICE_AT.map(t => t + 0.3), 0.001, "конец фраз");
  const level = (await media.loudnessProfile(voice)).integrated;
  assert.ok(Number.isFinite(level));
  assert.equal(analysis.loudness, level);
  const out = path.join(dir, "mix.m4a");
  let last = 0;
  await media.mixAudio({ path: orig, offset: 0 }, voice, out, opts({ voiceAnalysis: analysis }), DURATION, (p) => {
    assert.ok(p >= last, "ход работы не идёт назад");
    last = p;
  });
  // ограничитель громкости задерживает звук на 1 мс — так и задумано
  assertAt(await sounds(out), [...ORIG_AT, ...VOICE_AT].map((t) => t + 0.001), 0.006, "сведение");
  const info = await media.probe(out);
  assert.ok(Math.abs(info.duration - DURATION) < 0.05, `длина ${info.duration}`);
});

test("задержка звука оригинала ставится точно, перевод остаётся на месте", { skip }, async () => {
  const analysis = await media.analyzeVoice(voice);
  const out = path.join(dir, "mix-delay.m4a");
  await media.mixAudio({ path: orig, offset: 0.12 }, voice, out, opts({ voiceAnalysis: analysis }), DURATION);
  assertAt(await sounds(out), [...ORIG_AT.map((t) => t + 0.12), ...VOICE_AT].map((t) => t + 0.001), 0.006, "с задержкой");
});

test("облегчённая копия (звук сжимается отдельно): звук там же, где в видео, копия звука — без изменений", { skip }, async () => {
  // видео: картинка с 0, звук AAC 256 кбит/с на 0,12 с позже — как у MKV с задержкой звука
  const video = path.join(dir, "video.mkv");
  await ff(["-f", "lavfi", "-t", String(DURATION), "-i", "color=c=gray:s=320x180:r=10", "-itsoffset", "0.12", "-i", orig,
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "256k", video]);
  const info = await media.probe(video);
  const offset = await media.audioOffset(video, info.start);
  assert.ok(Math.abs(offset - 0.12) < 0.03, `задержка ${offset}`);
  const light = path.join(dir, "light.mp4"), origOut = path.join(dir, "orig-copy.mka");
  await media.makeLight(video, light, info.duration, null, null, { copyAudio: info.audioCopyable, origOut, audio: info.audio, origOffset: offset });
  const lightInfo = await media.probe(light);
  // пережат, а не скопирован как есть (256 кбит/с); точной цифры нет — тишина сжимается почти в ноль
  assert.ok(lightInfo.audio.kbps < 150, `звук для Яндекса сжат: ${lightInfo.audio.kbps} кбит/с`);
  const inVideo = await sounds(video);
  assertAt(await sounds(light), inVideo, 0.006, "облегчённая копия");
  await media.makeLight(video, light, info.duration, null, null, { single: true, origOut, audio: info.audio, origOffset: offset });
  assertAt(await sounds(light), inVideo, 0.006, "резервное кодирование одним процессом");
  // копия звука оригинала — тот же звук, только без задержки (её возвращают сведение и копия)
  assertAt(await sounds(origOut), inVideo.map((t) => t - offset), 0.006, "копия звука");
});

test("Предпрослушивание с начала учитывает задержку оригинала, параллельные фрагменты независимы", { skip }, async () => {
  const voiceAnalysis = await media.analyzeVoice(voice);
  const parts = await Promise.all([0.3, 0.7].map(async (offset, i) => {
    const { data } = await media.renderPreview({ path: orig, offset }, voice, 0, 9, opts({ voiceAnalysis }));
    const file = path.join(dir, `preview-${i}.m4a`);
    writeFileSync(file, data);
    return (await sounds(file)).filter(t => t < 8);
  }));
  assertAt(parts[0], [3.3, 6.5], 0.01);
  assertAt(parts[1], [3.7, 6.5], 0.01);
});

test("Нечитаемая дорожка перевода не выдаётся за тишину", { skip }, async () => {
  const bad = path.join(dir, "bad.mp3");
  writeFileSync(bad, "no voice");
  await assert.rejects(media.analyzeVoice(bad), /прочитать звуковую дорожку/);
});

test("формат «Всегда MP4»: картинка копируется как есть, звук, которого MP4 не берёт, — в AAC, субтитры встроены", { skip }, async () => {
  assert.deepEqual([media.videoPlan("mkv", "aac", "mp4").ext, media.videoPlan("mkv", "aac", "mp4").origCodec], ["mp4", "copy"]);
  assert.equal(media.videoPlan("avi", "pcm_s16le", "mp4").origCodec, "aac", "PCM в MP4 не кладётся — пережимаем");
  assert.equal(media.videoPlan("mp4", "aac", "mkv").ext, "mkv");
  assert.equal(media.videoPlan("avi", "mp3", "source").ext, "avi");
  // исходник — MKV со звуком PCM (MP4 его не принимает)
  const video = path.join(dir, "src-pcm.mkv");
  await ff(["-f", "lavfi", "-t", String(DURATION), "-i", "color=c=gray:s=320x180:r=10", "-i", orig,
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le", video]);
  const subs = path.join(dir, "subs.srt");
  writeFileSync(subs, "1\n00:00:01,000 --> 00:00:02,000\nПривет\n");
  const info = await media.probe(video);
  const plan = media.videoPlan("mkv", info.audioCodec, "mp4");
  const out = path.join(dir, "out [RU].mp4");
  await media.mux(video, voice, subs, out, opts({ voiceAnalysis: await media.analyzeVoice(voice), origInfo: info.audio }),
    DURATION, null, null, plan);
  const streams = (await ff(["-i", out, "-map", "0", "-c", "copy", "-f", "null", "-"])).match(/Stream #0:\d+\[0x[^\n]*/g).join("\n"); // только входной файл
  assert.match(streams, /Video: h264/);
  assert.equal(streams.match(/Audio: aac/g)?.length, 2, `две дорожки AAC:\n${streams}`);
  assert.match(streams, /Subtitle: mov_text/);
  // картинка побитно та же: размер и контрольная сумма каждого видеопакета исходника и итога совпадают
  // (метки времени у MKV и MP4 в разных единицах — их не сравниваем)
  const packets = (f) => new Promise((resolve, reject) => {
    const p = spawn(FFMPEG.pathname.replace(/^\/(\w:)/, "$1").replaceAll("%20", " "),
      ["-v", "error", "-i", f, "-map", "0:v", "-c", "copy", "-f", "framecrc", "-"], { windowsHide: true });
    let o = "";
    p.stdout.on("data", (d) => { o += d; });
    p.on("close", (code) => (code ? reject(new Error(`framecrc ${f}`))
      : resolve(o.split("\n").filter((l) => /^0,/.test(l)).map((l) => l.split(",").slice(4, 6).join(",").trim()))));
  });
  const [a, b] = [await packets(video), await packets(out)];
  assert.ok(a.length > 100, `кадров ${a.length}`);
  assert.deepEqual(b, a, "картинка не пережата");
});

test("15 одновременных сборок из готовой дорожки дают по два звуковых потока", { skip }, async () => {
  const video = path.join(dir, "parallel.mp4");
  const mixed = path.join(dir, "parallel.m4a");
  await ff(["-f", "lavfi", "-i", "color=c=gray:s=160x90:r=10", "-i", orig, "-t", "8",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", video]);
  await ff(["-i", voice, "-t", "8", "-c:a", "aac", mixed]);
  const files = Array.from({ length: 15 }, (_, i) => path.join(dir, `parallel-${i}.mp4`));
  const results = await Promise.allSettled(files.map(out => media.mux(video, null, null, out,
    opts({ premixed: mixed, premixedGain: 2 }), 8, null, null, media.videoPlan("mp4", "aac", "mp4"))));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value.autoGainDb, 2);
  }
  for (const out of files) {
    const streams = (await ff(["-i", out, "-map", "0", "-c", "copy", "-f", "null", "-"])).split("Stream mapping:")[0];
    assert.match(streams, /Video: h264/);
    assert.equal(streams.match(/Audio: aac/g)?.length, 2);
    assert.match(streams, /Duration: 00:00:08/);
  }
});

test("Перевод первым, оригинал вторым — в облако, кэш, плеер и сборку идёт выбранная дорожка", { skip }, async () => {
  const file = path.join(dir, "dub.mp4");
  await ff(["-f", "lavfi", "-i", "color=c=gray:s=160x90:r=5", "-i", voice, "-i", orig,
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-t", "9", "-c:v", "libx264", "-c:a", "aac",
    "-metadata:s:a:0", "language=rus", "-metadata:s:a:0", "title=Перевод",
    "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=Оригинал", file]);
  const info = await media.probe(file, null, undefined, 1);
  assert.deepEqual(info.tracks.map(t => [t.lang, t.title]), [["rus", "Перевод"], ["eng", "Оригинал"]]);
  assert.equal(info.audio.channels, 2);
  await assert.rejects(media.probe(file, null, undefined, 2), /исчезла/);
  const light = path.join(dir, "selected.mp4"), cache = path.join(dir, "selected.mka");
  await media.makeLight(file, light, 9, null, null, { track: 1, copyAudio: true, audio: info.audio, origOut: cache });
  const check = async (f, stream) => assertAt((await sounds(f, stream)).filter(t => t < 8), [3], 0.04);
  await check(light);
  await check(cache);
  const options = opts({ track: 1, voiceGain: 0, voiceAnalysis: await media.analyzeVoice(voice) });
  const out = path.join(dir, "selected.mkv");
  await media.mux(file, voice, null, out, options, 9);
  await check(out, "0:a:1");
  await check(out, "0:a:0");
  assert.equal((await media.probe(out)).tracks[1].lang, "eng");
  for (const input of [file, { path: cache, offset: 0 }]) {
    const { data } = await media.renderPreview(input, voice, 0, 9, options);
    const preview = path.join(dir, "selected.m4a");
    writeFileSync(preview, data);
    await check(preview);
  }
});

test.after(() => rmSync(dir, { recursive: true, force: true }));

test("FFmpeg: статистика не скрывает ошибку, а код прерывания виден даже без текста", () => {
  const stats = "size= 12KiB time=00:00:03.5 speed=3x\r".repeat(200);
  assert.match(media.ffmpegFailure("No space left on device\n" + stats, 1).message, /No space/);
  assert.doesNotMatch(media.ffmpegFailure(stats, 123).message, /speed=|time=/);
  assert.match(media.ffmpegFailure("[dec:aac @ 000] Terminating thread with return code -1145393733\n" + stats, 7).message, /AAC/);
});

test("ADTS: повреждённый заголовок нулевой длины и обрыв не зацикливают сборку", async () => {
  const file = path.join(dir, "bad.aac");
  for (const data of [[255, 241, 0, 0, 0, 0, 0], [255, 241, 0, 0, 1, 0, 0]]) {
    writeFileSync(file, Buffer.from(data));
    await assert.rejects(media.appendAdts(file, null, 0, Infinity), { code: "FFMPEG" });
  }
});
