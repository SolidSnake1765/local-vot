// Настоящая программа (Electron) в отдельной папке данных (LOCAL_VOT_DATA_DIR): восстановление списка видео,
// продолжение недоделанного, сохранение при закрытии, «выключить компьютер после очереди» без выключения.
// Входа в Яндекс в этой папке нет — запущенные видео ожидаемо заканчиваются ошибкой «Войдите в Яндекс».
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const skip = (!existsSync(ELECTRON) || !existsSync(FFMPEG)) && "нет Electron или vendor/ffmpeg";
const base = path.join(os.tmpdir(), `local-vot-test-app-${process.pid}`);
rmSync(base, { recursive: true, force: true });
mkdirSync(base, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;

// маленькое видео и звук для заготовленного списка
const video = path.join(base, "clip.mp4"), voice = path.join(base, "voice.m4a");
if (!skip) {
  await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-t", "8", "-i", "color=c=gray:s=160x90:r=5",
      "-c:v", "libx264", "-preset", "ultrafast", video], { windowsHide: true });
    p.on("close", (c) => (c ? reject(new Error("видео не сделалось")) : resolve()));
  });
  copyFileSync(video, voice); // как «перевод» сойдёт любой файл: прослушивание в проверке не запускается
}

/** Запустить программу с подготовленной папкой данных; вернуть { evaluate, close, exited, log }. */
async function launch(dir, port, env = {}) {
  const app = spawn(ELECTRON, [".", `--remote-debugging-port=${port}`],
    { cwd: ROOT, env: { ...process.env, ...env, LOCAL_VOT_DATA_DIR: dir, LOCAL_VOT_TEST_HIDDEN: "1", LOCAL_VOT_DRY_SHUTDOWN: "1" }, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  app.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-600); });
  const state = { exited: false };
  app.on("exit", () => { state.exited = true; });
  let page;
  for (let i = 0; i < 60 && !page && !state.exited; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((p) => p.type === "page"); } catch { /* ещё не готово */ }
  }
  if (!page) {
    app.kill();
    assert.fail(`Скрытое окно не ответило (${app.exitCode}): ${diagnostics}`);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const evaluate = (expression) => new Promise((resolve) => {
    const n = ++seq;
    const on = (e) => { const m = JSON.parse(e.data); if (m.id === n) { ws.removeEventListener("message", on); resolve(m.result?.result?.value); } };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  const waitExit = async (ms) => { for (let i = 0; i < ms / 250 && !state.exited; i++) await sleep(250); return state.exited; };
  // ждать, пока выражение в окне не станет истинным (сервер сборки бывает в разы медленнее — не «на глаз»)
  const waitFor = async (expression, ms = 30_000) => {
    for (let i = 0; i < ms / 250; i++) {
      if (await evaluate(expression)) return true;
      await sleep(250);
    }
    return false;
  };
  return {
    evaluate, state, waitExit, waitFor,
    // Закрываем только своё скрытое окно, без обращения к процессам Windows.
    close: async () => { app.send("close"); return waitExit(30_000); },
    kill: () => { try { ws.close(); } catch { /* уже закрыт */ } app.kill(); },
    log: () => readdirSync(path.join(dir, "profile", "logs")).map((f) => readFileSync(path.join(dir, "profile", "logs", f), "utf8")).join(""),
  };
}

const cardsJs = `[...document.querySelectorAll(".job")].map((n) => ({ id: n.dataset.id, state: n.dataset.state,
  steps: [...n.querySelectorAll(".step")].map((s) => s.className.replace("step", "").trim() + ":" + s.querySelector(".step-detail").textContent),
  error: n.querySelector(".job-error").hidden ? "" : n.querySelector(".job-error").textContent,
  outputs: n.querySelectorAll(".output").length, preview: n.querySelector(".preview")?.hidden === false }))`;

test("список видео между запусками: восстановление, продолжение, сохранение при закрытии", { skip, timeout: 120_000 }, async () => {
  const dir = path.join(base, "restore");
  const profile = path.join(dir, "profile"), cache = path.join(dir, "temp", "cache");
  mkdirSync(path.join(cache, id(1)), { recursive: true });
  mkdirSync(profile, { recursive: true });
  copyFileSync(voice, path.join(cache, id(1), "voice.ru.mp3"));
  mkdirSync(path.join(dir, "temp", "work-old"), { recursive: true });
  writeFileSync(path.join(cache, "deadbeef-orig.mka"), "мусор прошлого запуска");
  const steps = { light: { state: "done", detail: "Громкость оригинала -19.3 LUFS" },
    upload: { state: "done", detail: "1 МБ за 1 с", title: "Загрузка на Google Диск" }, translate: { state: "done", detail: "Обычные голоса" },
    save: { state: "done", detail: "Оригинал 30% под переводом" } };
  const job = { file: video, name: "clip.mp4", lively: false, lang: "auto", diskPath: null, duration: 8, outputs: [], save: null,
    sound: null, savedSound: null, origOffset: 0, origLoudness: -19, steps: null, error: "", mode: "translate", replace: false, translation: null };
  const jobs = [
    { ...job, id: id(1), no: 1, state: "done", voiceUsed: false, langUsed: "auto", steps, outputs: [video],
      translation: { audio: path.join(cache, id(1), "voice.ru.mp3"), subs: null, subsCount: 0, lively: false, lang: "auto",
        analysis: { loudness: -18, segments: [[1, 2]] } } },
    { ...job, id: id(2), no: 2, state: "error", error: "Речь в видео не похожа на английский.",
      steps: { translate: { state: "error", detail: "Речь в видео не похожа на английский." } } },
    { ...job, id: id(3), no: 3, state: "idle" },
    { ...job, id: id(4), no: 4, state: "queued" },
  ];
  writeFileSync(path.join(profile, "queue.json"), JSON.stringify({ version: 1, jobs, order: [id(3), id(1), id(4), id(2)] }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true }));

  const app = await launch(dir, 9351);
  try {
    // список на месте и недоделанное уже отработало (без входа — ошибкой)
    await app.waitFor(`document.querySelectorAll(".job").length === 4
      && document.querySelector('.job[data-id="${id(4)}"]')?.dataset.state === "error"`);
    assert.ok(await app.waitFor(`document.querySelector(".output-size")?.textContent.endsWith("КБ")
      && document.querySelectorAll(".job-size").length === 4 && document.getElementById("queueSize").textContent.includes("В работе")`));
    const cards = await app.evaluate(cardsJs);
    assert.deepEqual(cards.map((c) => c.id), [id(3), id(1), id(4), id(2)], "порядок");
    const [idle, done, resumed, failed] = cards;
    assert.equal(idle.state, "idle");
    assert.equal(await app.evaluate('document.querySelectorAll(".job audio").length'), 1);
    assert.ok(await app.evaluate(`(async () => {
      const input = document.querySelector('[data-setting="saveAudio"]');
      const el = document.querySelector('.job .save-opt[data-key="saveAudio"]');
      for (let i = 0; i < 9; i++) input.click();
      await new Promise(resolve => requestAnimationFrame(resolve));
      return el.classList.contains("on") === input.checked;
    })()`));
    assert.equal(await app.evaluate('getComputedStyle(document.getElementById("parallelJobs")).appearance'), "base-select");
    assert.equal(done.state, "done");
    assert.deepEqual([done.outputs, done.preview], [1, true], "готовое — с файлом и прослушиванием");
    assert.match(done.steps.join(" | "), /done:Громкость оригинала -19\.3 LUFS/);
    // шаг загрузки назван по облаку видео; у нетронутого видео — общее название
    const uploadTitle = (n) => app.evaluate(`document.querySelector('.job[data-id="${id(n)}"] .step:nth-child(2) .step-title').textContent`);
    assert.equal(await uploadTitle(1), "Загрузка на Google Диск");
    assert.equal(await uploadTitle(3), "Загрузка в облако");
    assert.equal(resumed.state, "error", "недоделанное продолжилось (без входа — ошибка)");
    assert.match(resumed.error, /Войдите в Яндекс/);
    assert.equal(failed.error, "", "одна и та же ошибка не повторяется под шагом");
    assert.match(failed.steps.join(" "), /Речь в видео не похожа на английский/);
    assert.ok(!existsSync(path.join(dir, "temp", "work-old")) && !existsSync(path.join(cache, "deadbeef-orig.mka")), "мусор убран");
    assert.ok(existsSync(path.join(cache, id(1), "voice.ru.mp3")), "кэш готового на месте");
    assert.ok(await app.close(), "программа закрылась");
    assert.match(app.log(), /список сохраняется/);
  } finally {
    app.kill();
  }
  const after = JSON.parse(readFileSync(path.join(profile, "queue.json"), "utf8"));
  assert.deepEqual(after.order, [id(3), id(1), id(4), id(2)]);
  assert.deepEqual(after.jobs.map((j) => j.state), ["idle", "done", "error", "error"]);
  assert.ok(existsSync(path.join(cache, id(1), "voice.ru.mp3")), "кэш пережил выход");
  assert.match(app.log(), /список сохраняется/);
});

test("выключить компьютер после очереди: отсчёт, отмена и выключение (без настоящего)", { skip, timeout: 120_000 }, async () => {
  for (const cancel of [true, "add", false]) {
    const dir = path.join(base, cancel === "add" ? "sd-add" : cancel ? "sd-cancel" : "sd-wait");
    mkdirSync(path.join(dir, "profile"), { recursive: true });
    const job = { id: id(9), no: 1, file: video, name: "clip.mp4", state: "idle", lively: false, lang: "auto", outputs: [] };
    writeFileSync(path.join(dir, "profile", "queue.json"), JSON.stringify({ version: 1, jobs: [job], order: [job.id] }));
    writeFileSync(path.join(dir, "profile", "settings.json"), JSON.stringify({ keepQueue: true }));
    const app = await launch(dir, cancel ? 9352 : 9353, { LOCAL_VOT_DRY_SHUTDOWN: "1", LOCAL_VOT_SHUTDOWN_SECONDS: "3" });
    try {
      await app.waitFor(`Boolean(document.querySelector(".job-start")) && !document.querySelector(".job-start").hidden`);
      await app.evaluate(`document.getElementById("shutdownAfter").click()`);
      await app.evaluate(`document.querySelector(".job-start").click()`);
      await app.waitFor(`!document.getElementById("askModal").hidden`);
      const title = await app.evaluate(`document.getElementById("askModal").hidden ? "" : document.getElementById("askTitle").textContent`);
      assert.equal(title, "Выключение компьютера");
      assert.equal(await app.evaluate(`document.getElementById("shutdownAfter").checked`), false, "галочка — один раз");
      if (cancel) {
        if (cancel === "add") {
          const another = path.join(dir, "another.mp4");
          copyFileSync(video, another);
          await app.evaluate(`window.api.addJobs([${JSON.stringify(another)}])`);
          assert.ok(await app.waitFor('document.getElementById("askModal").hidden'));
        } else await app.evaluate(`[...document.querySelectorAll("#askBtns button")].find((b) => b.textContent === "Не выключать").click()`);
        assert.equal(await app.waitExit(6000), false, "после отмены программа работает");
        assert.ok(await app.close());
        assert.match(app.log(), /\[выключение\] отменено/);
      } else {
        assert.ok(await app.waitExit(20_000), "программа закрылась сама");
        const log = app.log();
        assert.match(log, /выключаем компьютер/);
        assert.match(log, /проверка: компьютер не выключается/);
        assert.equal(log.match(/закрытие программы/g).length, 1, "уборка — один раз");
      }
    } finally {
      app.kill();
    }
  }
});

test("облако: Google Диск без входов — кнопка в шапке, окно облака, подсказки, понятная ошибка, смена облака", { skip, timeout: 120_000 }, async () => {
  const dir = path.join(base, "google");
  mkdirSync(path.join(dir, "profile"), { recursive: true });
  const job = { id: id(7), no: 1, file: video, name: "clip.mp4", state: "queued", lively: true, lang: "en", outputs: [] };
  writeFileSync(path.join(dir, "profile", "queue.json"), JSON.stringify({ version: 1, jobs: [job], order: [job.id] }));
  writeFileSync(path.join(dir, "profile", "settings.json"), JSON.stringify({ keepQueue: true, storage: "google", livelyVoice: true }));
  const app = await launch(dir, 9354);
  const ui = () => app.evaluate(`(() => {
    const acc = (k) => {
      const opt = document.querySelector('.cloud-opt[data-cloud="' + k + '"]');
      return { selected: opt.classList.contains("selected"), text: opt.querySelector('[data-acc="text"]').textContent,
        btn: opt.querySelector('[data-acc="btn"]').textContent };
    };
    return { name: document.querySelector(".cloud-name").textContent, sub: document.getElementById("cloudSub").textContent,
      need: document.getElementById("cloudBtn").classList.contains("need"), open: !document.getElementById("cloudModal").hidden,
      yandex: acc("yandex"), google: acc("google"), voiceNote: !document.getElementById("cloudVoiceNote").hidden,
      voiceTag: document.getElementById("voiceTag").hidden ? null : document.querySelector("#voiceTag .vt-long").textContent, error: document.querySelector(".job-error").textContent };
  })()`);
  try {
    await app.waitFor(`document.querySelector('.job[data-id="${id(7)}"]')?.dataset.state === "error"`);
    let u = await ui();
    assert.deepEqual([u.name, u.sub, u.need, u.open], ["Облако", "Нужен вход в облако", true, false]);
    assert.match(u.error, /Войдите в Google \(кнопка «Облако» вверху\)/);
    assert.equal(u.voiceTag, "Живые голоса не работают — нет входа в Яндекс", "метка в шапке");
    // окно облака: выбран Google Диск, у обоих — «войти», у Яндекса — «только для живых голосов»
    await app.evaluate(`document.getElementById("cloudBtn").click()`);
    u = await ui();
    assert.ok(u.open);
    assert.deepEqual(u.google, { selected: true, text: "Вход не выполнен", btn: "Войти через Google" });
    assert.deepEqual(u.yandex, { selected: false, text: "Вход не выполнен — нужен только для живых голосов", btn: "Войти через Яндекс" });
    assert.ok(u.voiceNote);
    // выбрали Яндекс Диск щелчком по карточке — шапка и подсказки следом; Esc закрывает окно
    await app.evaluate(`document.querySelector('.cloud-opt[data-cloud="yandex"] ul').click()`);
    u = await ui();
    assert.deepEqual([u.name, u.sub, u.yandex.selected, u.google.selected, u.voiceNote],
      ["Облако", "Нужен вход в облако", true, false, false]);
    assert.equal(u.voiceTag, "Живые голоса не работают — нет входа в Яндекс", "метка — при любом облаке, пока нет входа в Яндекс");
    assert.equal(u.yandex.text, "Вход не выполнен");
    await app.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
    assert.equal((await ui()).open, false);
    assert.ok(await app.close(), "программа закрылась");
  } finally {
    app.kill();
  }
  assert.equal(JSON.parse(readFileSync(path.join(dir, "profile", "settings.json"), "utf8")).storage, "yandex", "выбор сохранился");
});

test("Ошибка сохранения — основной вариант повтора использует кэш без входа в облако", { skip, timeout: 60000 }, async () => {
  const dir = path.join(base, "retry-save");
  const profile = path.join(dir, "profile");
  const cache = path.join(dir, "temp", "cache", id(8));
  mkdirSync(profile, { recursive: true });
  mkdirSync(cache, { recursive: true });
  const audio = path.join(cache, "voice.ru.mp3");
  writeFileSync(audio, "test audio");
  // Старый файл удалён вручную. По тому же пути появится новый — его нельзя отправить в Корзину.
  const previous = path.join(dir, "clip [RU живые, голос].mp3");
  const job = { id: id(8), file: video, name: "clip.mp4", state: "error", error: "ffmpeg", outputs: [previous],
    steps: { save: { state: "error", detail: "ffmpeg" } },
    translation: { audio, lang: "ja", lively: true, analysis: { loudness: -18, segments: [] } } };
  writeFileSync(path.join(profile, "queue.json"), JSON.stringify({ version: 1, jobs: [job], order: [job.id] }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, saveVideo: false, saveVoice: true, outputDir: dir }));
  const app = await launch(dir, 9356);
  try {
    assert.ok(await app.waitFor('document.querySelector(".job-remux")?.textContent === "Повторить сохранение"'));
    await app.evaluate('document.querySelector(".job-remux").click()');
    assert.ok(await app.waitFor('document.querySelector(".job")?.dataset.state === "done"'));
    assert.ok(await app.waitFor('document.querySelector(".output-size")?.textContent === "10 Б"'));
    assert.doesNotMatch(app.log(), /ERROR +\[окно\]/);
    assert.equal(readFileSync(previous, "utf8"), "test audio");
    assert.equal(await app.evaluate(`document.querySelectorAll(".output").length`), 1);
    assert.equal(await app.evaluate("window.api.listJobs().then(([j]) => j.track)"), 0);
    assert.ok(await app.close());
  } finally { app.kill(); }
});

test("200 карточек, 90 смен лимита, язык и оформление во время запуска очереди", { skip, timeout: 90000 }, async () => {
  const dir = path.join(base, "large");
  const profile = path.join(dir, "profile");
  mkdirSync(profile, { recursive: true });
  const jobs = Array.from({ length: 200 }, (_, i) => ({
    id: id(i), file: video, name: `clip-${i}.mp4`, state: "idle", lively: true, lang: "ja", outputs: [],
  }));
  writeFileSync(path.join(profile, "queue.json"), JSON.stringify({ version: 1, jobs, order: jobs.map((j) => j.id) }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, livelyVoice: true, sourceLang: "ja" }));
  const app = await launch(dir, 9355);
  try {
    assert.ok(await app.waitFor('document.querySelectorAll(".job").length === 200'));
    await app.evaluate('document.querySelector(".work").scrollTop = 3500');
    assert.ok(await app.waitFor(`document.getElementById("quickDrop").offsetHeight > 0`));
    assert.ok(await app.evaluate(`(() => {
      const dz = document.getElementById("quickDrop").getBoundingClientRect();
      const area = document.querySelector(".work").getBoundingClientRect();
      return dz.top >= area.top && dz.top < area.top + 16 && dz.height <= 44 &&
        document.elementFromPoint(dz.left + 20, dz.top + 15).closest("#quickDrop") !== null;
    })()`));
    await app.evaluate('document.querySelector(".work").scrollTop = 0');
    assert.ok(await app.waitFor('!document.getElementById("quickDrop").offsetHeight'));
    const state = await app.evaluate(`(async () => {
      const byId = (id) => document.getElementById(id);
      const change = (el, v) => { el.value = v; el.dispatchEvent(new Event("change")); };
      const jobs = byId("parallelJobs");
      if (document.querySelector(".job audio")) throw new Error("Плеер создан без перевода");
      const disk = byId("diskJobs");
      const lang = document.querySelector(".job-lang");
      change(lang, "ko");
      change(byId("season"), "winter");
      const lights = () => getComputedStyle(document.querySelector(".topbar"), "::before").backgroundImage !== "none";
      const winter = document.body.classList.contains("winter") && lights() && byId("snow").childElementCount === 16;
      const themes = [];
      for (const theme of ["frost", "spring", "summer", "autumn", "halloween"]) {
        change(byId("season"), theme);
        const style = getComputedStyle(byId("dropzone"), "::before");
        const image = new Image();
        image.src = style.backgroundImage.slice(5, -2);
        await image.decode();
        themes.push([theme, image.naturalWidth > 0, style.pointerEvents,
          getComputedStyle(byId("snow").firstChild).animationName, lights()]);
      }
      change(byId("season"), "off");
      await window.api.startAll();
      for (let i = 0; i < 90; i++) {
        change(jobs, String((i % 15) + 1));
        change(disk, String(15 - (i % 15)));
      }
      change(disk, "15");
      const saved = await window.api.getSettings();
      return [jobs.options.length, saved.parallelJobs, disk.options.length, saved.diskJobs, getComputedStyle(disk).appearance, byId("settingsLang").disabled, byId("settingsLang").value,
        lang.value, document.querySelector(".job-lively").checked, winter, byId("snow").hidden, themes];
    })()`);
    assert.deepEqual(state, [15, 15, 15, 15, "base-select", false, "ja", "ko", true, true, true, [
      ["frost", true, "none", "snowfall", false],
      ["spring", true, "none", "drifting", false], ["summer", true, "none", "firefly", false],
      ["autumn", true, "none", "drifting", false], ["halloween", true, "none", "firefly", false],
    ]]);
    assert.ok(await app.waitFor('document.querySelectorAll(\'.job[data-state="error"]\').length === 200'));
    assert.ok(await app.close());
    const saved = JSON.parse(readFileSync(path.join(profile, "settings.json"), "utf8"));
    assert.deepEqual([saved.parallelJobs, saved.diskJobs], [15, 15]);
    assert.doesNotMatch(app.log(), /ERROR +\[окно\]/);
  } finally { app.kill(); }
});

test("Пауза держит очередь при смене лимита, добавлении и перезапуске, отмена её снимает", { skip, timeout: 90000 }, async () => {
  const dir = path.join(base, "pause");
  const profile = path.join(dir, "profile");
  mkdirSync(profile, { recursive: true });
  const job = { id: id(1), file: video, name: "clip.mp4", state: "queued", outputs: [] };
  const saved = path.join(profile, "queue.json");
  writeFileSync(saved, JSON.stringify({ version: 1, paused: true, jobs: [job], order: [job.id] }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, autoStart: true }));
  const second = path.join(dir, "second.mp4");
  copyFileSync(video, second);
  let app = await launch(dir, 9357);
  try {
    assert.ok(await app.waitFor('document.querySelector(".job") && document.body.classList.contains("paused")'));
    const added = await app.evaluate(`window.api.addJobs([${JSON.stringify(second)}])`);
    assert.equal(added.added[0].bytes, readFileSync(second).length);
    await app.evaluate('window.api.setSettings({ parallelJobs: 15, diskJobs: 2 })');
    assert.deepEqual(await app.evaluate("window.api.listJobs().then(list => list.map(j => j.state))"), ["queued", "queued"]);
    assert.ok(await app.close());
  } finally { app.kill(); }
  assert.equal(JSON.parse(readFileSync(saved, "utf8")).paused, true);
  app = await launch(dir, 9357);
  try {
    assert.ok(await app.waitFor('document.querySelectorAll(".job").length === 2 && !document.getElementById("pauseStatus").hidden'));
    await app.evaluate("window.api.cancelAll()");
    assert.ok(await app.waitFor('!document.body.classList.contains("paused")'));
    // Больше одного прохода планировщика, даже если локальная проверка входа завершилась мгновенно.
    for (let n = 0; n < 20; n++) copyFileSync(video, path.join(dir, `extra-${n}.mp4`));
    await app.evaluate("window.api.setSettings({ autoStart: false, parallelJobs: 1 })");
    await app.evaluate(`window.api.addJobs([${JSON.stringify(dir)}])`);
    assert.equal(await app.evaluate(`(async () => {
      document.getElementById("shutdownAfter").click();
      const start = window.api.startAll();
      const pause = window.api.setPaused(true);
      await start;
      return pause;
    })()`), true);
    assert.ok(await app.waitFor('document.getElementById("shutdownAfter").disabled && !document.getElementById("shutdownAfter").checked'));
    await app.evaluate('document.getElementById("pauseQueue").click()');
    assert.ok(await app.waitFor('window.api.listJobs().then(list => list.every(j => j.state === "error"))'));
    assert.ok(await app.close());
  } finally { app.kill(); }
});

test("Повторы в папке и при выборе нескольких видео — панель, переходы и удаление", { skip, timeout: 60000 }, async () => {
  const dir = path.join(base, "duplicates");
  const profile = path.join(dir, "profile");
  const folder = path.join(dir, "clips");
  mkdirSync(profile, { recursive: true });
  mkdirSync(folder);
  const jobs = Array.from({ length: 32 }, (_, i) => {
    const name = `clip-${i}.mp4`;
    const file = path.join(folder, name);
    copyFileSync(video, file);
    return { id: id(i), name, file, state: "idle", outputs: [] };
  });
  copyFileSync(voice, path.join(folder, "clip-1 [RU].m4a"));
  copyFileSync(video, path.join(folder, "other.mp4"));
  copyFileSync(voice, path.join(folder, "Other [RU живые, голос].mp3"));
  writeFileSync(path.join(profile, "queue.json"), JSON.stringify({ version: 1, jobs, order: jobs.map(j => j.id) }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, autoStart: false }));
  const app = await launch(dir, 9358);
  try {
    assert.ok(await app.waitFor('document.querySelectorAll(".job").length === 32'));
    const repeat = await app.evaluate(`window.api.addJobs([${JSON.stringify(folder)}])`);
    assert.equal(repeat.review.length, 1);
    assert.equal(repeat.review[0].translated, true);
    const skipped = await app.evaluate(`window.api.confirmJobs(${JSON.stringify(repeat.id)}, [{mode:"skip"}])`);
    assert.equal(skipped.added.length, 0);
    assert.match(skipped.note, /при выборе дорожек: 1/);
    assert.equal(new Set(repeat.duplicateIds).size, 32);
    const paths = [jobs[25].file.toUpperCase(), jobs[2].file, jobs[25].file];
    const click = (id) => app.evaluate(`document.getElementById("${id}").click()`);
    await app.evaluate(`import("./app.js").then(m => m.addFiles(${JSON.stringify(paths)}))`);
    assert.match(await app.evaluate('document.getElementById("duplicateCount").textContent'), /1 из 2/);
    await click("findDuplicate");
    assert.ok(await app.waitFor(`document.querySelector(".located")?.dataset.id === "${id(25)}" &&
      document.querySelector(".located").getBoundingClientRect().top >= document.getElementById("queueBar").getBoundingClientRect().bottom - 1 &&
      document.querySelector(".located").getBoundingClientRect().top < innerHeight`));
    await click("findDuplicate");
    assert.equal(await app.evaluate('document.querySelector(".located")?.dataset.id'), id(2));
    await app.evaluate('document.querySelector(".located .job-drop").click()');
    assert.ok(await app.waitFor('document.getElementById("duplicateCount").textContent === "Видео уже в очереди"'));
    await click("dismissDuplicates");
    assert.equal(await app.evaluate('document.getElementById("duplicates").hidden'), true);
    const other = path.join(dir, jobs[1].name);
    copyFileSync(video, other);
    const mixed = await app.evaluate(`window.api.addJobs(${JSON.stringify([jobs[1].file, other, other])})`);
    assert.equal(mixed.added.length, 1);
    assert.deepEqual(mixed.duplicateIds, [jobs[1].id, mixed.added[0].id]);
    assert.ok(await app.close());
  } finally { app.kill(); }
});

test("Папка переводов — просмотр, отмена, выбор дорожки и сохранение решения без автостарта", { skip, timeout: 60000 }, async () => {
  const dir = path.join(base, "renew");
  const profile = path.join(dir, "profile");
  const folder = path.join(dir, "films");
  mkdirSync(profile, { recursive: true });
  mkdirSync(folder);
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, autoStart: true }));
  const sound = path.join(dir, "silence.raw");
  writeFileSync(sound, Buffer.alloc(16000 * 2 * 8));
  const dub = path.join(folder, "film [RU].mp4");
  await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-v", "error", "-i", video, "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", sound,
      "-map", "0:v", "-map", "1:a", "-map", "1:a", "-c:v", "copy", "-c:a", "aac",
      "-metadata:s:a:0", "language=rus", "-metadata:s:a:1", "language=eng", dub], { windowsHide: true });
    p.on("close", c => c ? reject(new Error("Не удалось создать тестовое видео")) : resolve());
  });
  const app = await launch(dir, 9359);
  try {
    assert.ok(await app.waitFor('document.getElementById("appVersion").textContent.includes("0.")'));
    const inspect = async () => {
      await app.evaluate(`void import("./app.js").then(m => m.scanFiles([${JSON.stringify(folder)}]))`);
      assert.ok(await app.waitFor('Boolean(document.querySelector(".review-mode"))', 5000));
    };
    await inspect();
    assert.equal(await app.evaluate('document.querySelector(".review-item select").value'), "1");
    await app.evaluate('document.querySelector("#askBtns button:last-child").click()');
    assert.ok(await app.waitFor('document.getElementById("askModal").hidden'));
    assert.equal(await app.evaluate("window.api.listJobs().then(list => list.length)"), 0);
    await inspect();
    await app.evaluate(`(() => {
      const mode = document.querySelector(".review-mode");
      mode.value = "renew";
      mode.dispatchEvent(new Event("change"));
      document.querySelector("#askBtns button").click();
    })()`);
    assert.ok(await app.waitFor('Boolean(document.querySelector(".job .audio-source"))', 5000));
    assert.deepEqual(await app.evaluate('window.api.listJobs().then(([j]) => [j.state, j.track, j.renew[0].dub, j.save.saveVideo])'),
      ["idle", 1, 0, true]);
    assert.equal(await app.evaluate('document.querySelector(".audio-source select").options[0].disabled'), true);
    for (const name of ["two [RU].mp4", "three [RU].mp4"]) copyFileSync(dub, path.join(folder, name));
    await inspect();
    assert.deepEqual(await app.evaluate('Array.from(document.querySelectorAll(".review-mode"), el => el.value)'), ["skip", "skip"]);
    await app.evaluate('document.querySelector(".review-actions button").click()');
    assert.deepEqual(await app.evaluate('Array.from(document.querySelectorAll(".review-mode"), el => el.value)'), ["renew", "renew"]);
    await app.evaluate('document.querySelector("#askBtns button").click()');
    assert.ok(await app.waitFor('document.querySelectorAll(".job .audio-source").length === 3', 5000));
    assert.equal(await app.evaluate('window.api.listJobs().then(list => list.every(j => j.state === "idle" && j.renew.length === 1))'), true);
    const change = async (index, selector, value) => {
      await app.evaluate(`(() => {
        const el = document.querySelectorAll(".job")[${index}].querySelector('${selector}');
        el.value = "${value}";
        el.dispatchEvent(new Event("change"));
      })()`);
    };
    const modes = 'Array.from(document.querySelectorAll(".job-mode"), el => el.value)';
    assert.deepEqual(await app.evaluate(modes), ["renew", "renew", "renew"]);
    assert.equal(await app.evaluate('document.querySelector(".job-path").textContent'), dub);
    await change(1, ".job-mode", "copy");
    assert.ok(await app.waitFor('!document.querySelectorAll(".audio-source")[1].querySelector("select").options[0].disabled', 3000));
    assert.deepEqual(await app.evaluate("window.api.listJobs().then(list => list.map(j => j.renew.length))"), [1, 0, 1]);
    await change(1, ".audio-source select", "0");
    assert.ok(await app.waitFor('document.querySelectorAll(".job-mode")[1].options[1].disabled', 3000));
    await change(1, ".audio-source select", "1");
    await change(1, '[aria-label="Какую дорожку заменить"]', "0");
    assert.ok(await app.waitFor('!document.querySelectorAll(".job-mode")[1].options[1].disabled', 3000));
    await change(1, ".job-mode", "renew");
    assert.ok(await app.waitFor('document.querySelectorAll(".audio-source")[1].querySelector("select").options[0].disabled', 3000));
    await change(1, ".job-mode", "copy");
    await change(2, ".job-mode", "skip");
    assert.ok(await app.waitFor('document.querySelector(".job[data-state=skipped] .job-start")?.hidden && document.querySelector("#queueStats").textContent.includes("1 пропущено")', 3000));
    assert.deepEqual(await app.evaluate(modes), ["renew", "copy", "skip"]);
    assert.deepEqual(await app.evaluate("window.api.listJobs().then(list => list.map(j => [j.state, j.renew.length, j.save?.saveVideo ?? null]))"),
      [["idle", 1, true], ["idle", 0, null], ["skipped", 0, null]]);
    assert.ok(await app.close());
    const [saved] = JSON.parse(readFileSync(path.join(profile, "queue.json"), "utf8")).jobs;
    assert.equal(saved.track, 1);
    assert.equal(saved.renew[0].file, dub);
  } finally { app.kill(); }
  const restored = await launch(dir, 9359);
  try {
    assert.ok(await restored.waitFor('document.querySelectorAll(".job-mode").length === 3'));
    assert.deepEqual(await restored.evaluate('Array.from(document.querySelectorAll(".job-mode"), el => el.value)'), ["renew", "copy", "skip"]);
    await restored.evaluate("window.api.startAll()");
    assert.ok(await restored.waitFor('document.querySelectorAll(".job[data-state=error]").length === 2', 5000));
    assert.equal(await restored.evaluate('document.querySelectorAll(".job")[2].dataset.state'), "skipped");
    assert.equal(await restored.evaluate('document.querySelector(".job-mode").parentElement.hidden'), true);
    await restored.evaluate(`(() => {
      const el = document.querySelectorAll(".job-mode")[2];
      el.value = "renew";
      el.dispatchEvent(new Event("change"));
    })()`);
    assert.ok(await restored.waitFor('document.querySelectorAll(".job")[2].dataset.state === "idle"', 3000));
    assert.equal(await restored.evaluate("window.api.listJobs().then(list => list[2].renew[0].dub)"), 0);
    assert.ok(await restored.close());
  } finally { restored.kill(); }
});

test("Выбор в очереди на паузе — отдельная дорожка, сохранение настроек и пропуск", { skip, timeout: 60000 }, async () => {
  const dir = path.join(base, "edit");
  const profile = path.join(dir, "profile");
  mkdirSync(profile, { recursive: true });
  const file = path.join(dir, "Видео " + "x".repeat(115) + ".mp4");
  copyFileSync(video, file);
  const audio = path.join(dir, "Видео [RU].m4a");
  const review = { tracks: [{ title: "Оригинал", lang: "eng", codec: "aac", channels: 2 }],
    labels: ["Дорожка рядом"], targets: [{ file: audio, kind: "saveAudio" }] };
  const job = { id: id(1), file, state: "queued", review, renew: review.targets, save: { saveAudio: true } };
  writeFileSync(path.join(profile, "queue.json"), JSON.stringify({ version: 1, paused: true, jobs: [job], order: [job.id] }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ keepQueue: true, saveVideo: true, saveAudio: false }));
  const app = await launch(dir, 9360);
  try {
    assert.ok(await app.waitFor('document.querySelector(".job-mode")?.value === "renew" && document.body.classList.contains("paused")'));
    assert.equal(await app.evaluate('document.querySelector(".job-path").textContent'), file);
    const layout = await app.evaluate(`(() => {
      const el = document.querySelector(".job-path");
      el.closest(".job").scrollIntoView();
      el.style.maxWidth = "320px";
      return [el.clientWidth, el.scrollWidth, el.offsetHeight];
    })()`);
    assert.ok(layout[0] > 0 && layout[1] <= layout[0] && layout[2] > 20, JSON.stringify(layout));
    const change = mode => app.evaluate(`(() => {
      const el = document.querySelector(".job-mode");
      el.value = "${mode}";
      el.dispatchEvent(new Event("change"));
    })()`);
    await change("copy");
    assert.ok(await app.waitFor('!document.querySelector(".renew-detail").textContent', 3000));
    await app.evaluate('document.querySelector(".save-opt[data-key=saveVoice]").click()');
    assert.ok(await app.waitFor('window.api.listJobs().then(([j]) => j.save?.saveVoice === true)', 3000));
    await change("renew");
    assert.ok(await app.waitFor('document.querySelector(".renew-detail").textContent.includes("Видео [RU].m4a")', 3000));
    assert.deepEqual(await app.evaluate("window.api.listJobs().then(([j]) => [j.state, j.save.saveVideo, j.save.saveAudio, j.renew[0].file])"),
      ["queued", false, true, audio]);
    await change("skip");
    assert.ok(await app.waitFor('document.querySelector(".job").dataset.state === "skipped" && !document.body.classList.contains("paused") && document.querySelector("#startAll").hidden', 3000));
    await app.evaluate("window.api.startAll()");
    assert.deepEqual(await app.evaluate("window.api.listJobs().then(([j]) => [j.state, j.save.saveVoice, j.renew.length])"), ["skipped", true, 0]);
    await change("copy");
    assert.ok(await app.waitFor('document.querySelector(".job").dataset.state === "idle" && !document.querySelector("#startAll").hidden', 3000));
    assert.ok(await app.close());
  } finally { app.kill(); }
});

test("Импорт папки и карточка — из нескольких соседних дорожек заменяется только выбранная вручную", { skip, timeout: 60000 }, async () => {
  const dir = path.join(base, "nearby");
  const folder = path.join(dir, "films");
  mkdirSync(folder, { recursive: true });
  const raw = path.join(dir, "silence.raw");
  writeFileSync(raw, Buffer.alloc(16000 * 2 * 8));
  const film = path.join(folder, "A & B.mp4");
  const audio = path.join(folder, "A & B [RU живые].m4a");
  for (const output of [film, audio]) {
    await new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, ["-v", "error", "-i", video, "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", raw,
        ...(output === film ? ["-map", "0:v", "-c:v", "copy"] : []), "-map", "1:a", "-c:a", "aac", output], { windowsHide: true });
      p.on("close", c => c ? reject(new Error("Не удалось создать тестовую дорожку")) : resolve());
    });
  }
  copyFileSync(film, path.join(folder, "Double.mp4"));
  for (const name of ["Double.rus.m4a", "Double [RU].m4a"]) copyFileSync(audio, path.join(folder, name));
  const app = await launch(dir, 9361);
  try {
    assert.ok(await app.waitFor('document.getElementById("appVersion").textContent.includes("0.")'));
    await app.evaluate(`void import("./app.js").then(m => m.scanFiles([${JSON.stringify(folder)}]))`);
    assert.ok(await app.waitFor('document.querySelectorAll(".review-item").length === 2', 5000));
    assert.deepEqual(await app.evaluate('Array.from(document.querySelectorAll(".review-nearby bdi"), el => el.textContent).sort()'),
      [path.basename(audio), "Double [RU].m4a", "Double.rus.m4a"]);
    assert.equal(await app.evaluate('document.querySelector(".review-nearby bdi").title'), audio);
    assert.equal(await app.evaluate('document.querySelectorAll(".review-mode")[1].options[1].disabled'), true);
    const pick = (scope, name) => app.evaluate(`(() => {
      const el = document.querySelector("${scope} .sidecar-select");
      el.value = Array.from(el.options).find(o => o.textContent === "${name}").value;
      el.dispatchEvent(new Event("change"));
    })()`);
    await app.evaluate('document.querySelector(".review-actions button").click()');
    assert.equal(await app.evaluate('document.querySelectorAll(".review-mode")[1].value'), "skip");
    assert.equal(await app.evaluate('document.querySelector(".review-detail").textContent'),
      "После проверки нового перевода заменим «A & B [RU живые].m4a»");
    await app.evaluate('document.querySelector(".review-actions button:nth-of-type(2)").click()');
    assert.equal(await app.evaluate('document.querySelector(".review-detail").textContent'), "Старые файлы останутся на месте.");
    await app.evaluate('document.querySelector(".review-actions button").click()');
    await pick(".review-item", "Double.rus.m4a");
    assert.equal(await app.evaluate('document.querySelectorAll(".review-mode")[1].value'), "renew");
    assert.match(await app.evaluate('document.querySelectorAll(".review-detail")[1].textContent'), /«Double\.rus\.m4a»/);
    await app.evaluate('document.querySelector("#askBtns button").click()');
    assert.ok(await app.waitFor('document.querySelector(".renew-detail")?.textContent.includes("A & B [RU живые].m4a")', 5000));
    const files = "window.api.listJobs().then(list => list.map(j => j.renew.map(t => t.file)))";
    assert.deepEqual(await app.evaluate(files), [[audio], [path.join(folder, "Double.rus.m4a")]]);
    await pick(".job", "Double [RU].m4a");
    assert.ok(await app.waitFor('document.querySelectorAll(".renew-detail")[1].textContent.includes("Double [RU].m4a")', 3000));
    assert.deepEqual(await app.evaluate(files), [[audio], [path.join(folder, "Double [RU].m4a")]]);
    assert.ok(await app.evaluate('window.api.listJobs().then(([,j]) => window.api.setJobReview(j.id, { mode:"renew", track:0, dub:-1, sidecar:99 }))'));
    assert.deepEqual(await app.evaluate(files), [[audio], [path.join(folder, "Double [RU].m4a")]]);
    await pick(".job", "Не заменять соседние дорожки");
    assert.ok(await app.waitFor('document.querySelectorAll(".job-mode")[1].value === "copy"', 3000));
    assert.deepEqual(await app.evaluate(files), [[audio], []]);
    assert.ok(await app.close());
  } finally { app.kill(); }
});

test.after(async () => {
  await sleep(500);
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});
