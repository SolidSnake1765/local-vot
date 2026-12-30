// Интерфейс: перетаскивание видео, вход в Яндекс, очередь заданий, настройки.
import { seasonalDecor } from "./season.js";
import { formatSize, sizeTitle, queueSize } from "./sizes.js";
const api = window.api;
// ошибки интерфейса — в журнал программы (иначе их никто не увидит)
window.addEventListener("error", (e) => api.logError(`${e.message} (${e.filename?.split("/").pop()}:${e.lineno})${e.error?.stack ? "\n" + e.error.stack : ""}`));
window.addEventListener("unhandledrejection", (e) => api.logError(`необработанная ошибка: ${e.reason?.stack ?? e.reason}`));
const $ = (id) => document.getElementById(id);

const STATE_LABEL = { idle: "Ожидает запуска", skipped: "Пропущено", queued: "В очереди", running: "Идёт перевод", done: "Готово", error: "Ошибка", cancelled: "Отменено" };
let STEPS = [];
let LANGS = [];
let loggedIn = false; // можно переводить: есть вход в облако, куда загружаются копии (кнопка «Облако»)
let storage = "yandex"; // выбранное облако (id из clouds.js)
const langName = (code) => LANGS.find((l) => l.code === code)?.name ?? code ?? "Авто";

const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

function fillLangSelect(select) {
  for (const l of LANGS) {
    const opt = document.createElement("option");
    opt.value = l.code;
    opt.textContent = l.name;
    select.append(opt);
  }
}
const cards = new Map(); // id задания → элементы карточки
// задание стартует сразу после добавления, и первые события могут прийти раньше, чем появится карточка
const early = new Map(); // id → события, ждущие своей карточки

// ---------- облака: выбор, вход и выход ----------
// Список облаков (название, описание, способ входа) приходит из главного процесса (clouds.js): новое облако
// появляется здесь само — карточкой в окне «Облако», в шапке и во входе.
let CLOUDS = []; // { id, title, who, login: "code" | "browser", lively, points, recommended, tip }
let accounts = {}; // id облака → { loggedIn, name, usedBytes, totalBytes }
const cloudInfo = (id) => CLOUDS.find((c) => c.id === id) ?? CLOUDS[0];
const voiceCloud = () => CLOUDS.find((c) => c.lively); // чей вход даёт живые голоса (Яндекс)
const signedIn = (id) => Boolean(accounts[id]?.loggedIn);

/** «имя · 0.6 из 10 ГБ ▬» в элемент el (место — если облако его сообщило). */
function renderAccount(el, acc) {
  el.textContent = "";
  const b = document.createElement("b");
  b.textContent = acc.name;
  el.append(b);
  if (!acc.totalBytes) return;
  el.append(` · ${(acc.usedBytes / 1024 ** 3).toFixed(1)} из ${(acc.totalBytes / 1024 ** 3).toFixed(0)} ГБ`);
  const meter = document.createElement("span");
  meter.className = "disk-meter";
  meter.title = `Занято ${Math.round((acc.usedBytes / acc.totalBytes) * 100)}%`;
  const fill = document.createElement("i");
  fill.style.width = `${Math.min(100, (acc.usedBytes / acc.totalBytes) * 100)}%`;
  meter.append(fill);
  el.append(meter);
}

let accountVersion = 0;
let accountReady;
async function refreshAccount() {
  const version = ++accountVersion;
  const snapshot = await api.cloudStatus();
  if (version !== accountVersion) return;
  accounts = snapshot;
  renderCloud();
}

/** Карточки облаков в окне «Облако» — один раз, по списку облаков. */
function buildCloudCards() {
  const voice = voiceCloud();
  for (const c of CLOUDS) {
    const node = $("cloudOptTpl").content.firstElementChild.cloneNode(true);
    node.dataset.cloud = c.id;
    node.querySelector("input").value = c.id;
    node.querySelector(".cloud-opt-title").textContent = c.title;
    node.querySelector(".cloud-rec").hidden = !c.recommended;
    const voiceLine = c.lively ? "Этот же вход даёт живые голоса."
      : `Живые голоса — только если войти и в ${voice.who} (в карточке «${voice.title}»). Без этого — обычные голоса.`;
    for (const text of [...c.points, voiceLine]) {
      const li = document.createElement("li");
      li.textContent = text;
      node.querySelector("ul").append(li);
    }
    const btn = node.querySelector('[data-acc="btn"]');
    btn.onclick = () => (signedIn(c.id) ? logoutFrom(btn, c) : startLogin(c));
    node.addEventListener("click", (e) => { if (!e.target.closest('[data-acc="btn"]')) chooseCloud(c.id); });
    $("cloudOptions").append(node);
  }
  const rec = CLOUDS.find((c) => c.recommended && c.tip);
  $("cloudTip").hidden = !rec;
  if (rec) $("cloudTip").textContent = rec.tip;
}

/** Кнопка «Облако» и напоминание о живых голосах в шапке, карточки окна — по выбору и входам. */
function renderCloud() {
  const cloud = cloudInfo(storage);
  const voice = voiceCloud();
  loggedIn = signedIn(cloud.id);
  // кнопка — вход во все облака, поэтому крупно «Облако»; ниже — какое выбрано и чей вход (если он есть)
  $("cloudBtn").classList.toggle("need", !loggedIn);
  if (loggedIn) {
    const line = document.createElement("span");
    renderAccount(line, accounts[cloud.id]);
    $("cloudSub").replaceChildren(`${cloud.title} · `, line);
  } else {
    $("cloudSub").textContent = "Нужен вход в облако";
  }
  for (const node of document.querySelectorAll(".cloud-opt")) {
    const c = cloudInfo(node.dataset.cloud);
    node.classList.toggle("selected", c.id === cloud.id);
    node.querySelector("input").checked = c.id === cloud.id;
    const text = node.querySelector('[data-acc="text"]');
    const btn = node.querySelector('[data-acc="btn"]');
    if (signedIn(c.id)) {
      text.textContent = "Вход: ";
      const line = document.createElement("span");
      renderAccount(line, accounts[c.id]);
      text.append(line);
    } else {
      text.textContent = c.lively && c.id !== cloud.id ? "Вход не выполнен — нужен только для живых голосов" : "Вход не выполнен";
    }
    btn.textContent = signedIn(c.id) ? "Выйти" : `Войти через ${c.who}`;
    btn.className = `btn btn-small${signedIn(c.id) ? " btn-ghost" : ""}`;
  }
  // живые голоса — только со входом в Яндекс, при любом облаке: метка в шапке (пока нет входа) и подробнее — в окне
  const noVoice = Boolean(voice) && !signedIn(voice.id);
  $("voiceTag").hidden = !noVoice;
  if (voice) {
    // длинная надпись — в широком окне, короткая — в узком (стили)
    $("voiceTag").replaceChildren(Object.assign(document.createElement("span"), { className: "vt-long",
      textContent: `Живые голоса не работают — нет входа в ${voice.who}` }),
    Object.assign(document.createElement("span"), { className: "vt-short", textContent: "Без живых голосов" }));
  }
  $("cloudVoiceNote").hidden = !noVoice || cloud.id === voice.id;
  if (voice) {
    $("cloudVoiceNote").textContent = `Выбрано облако «${cloud.title}», а вход в ${voice.who} не выполнен — видео будут переводиться `
      + `обычными голосами. Для живых голосов войдите в ${voice.who} в карточке «${voice.title}» — выбранное облако не изменится.`;
  }
  syncDependent();
}

const openCloud = () => { $("cloudModal").hidden = false; };
const closeCloud = () => { $("cloudModal").hidden = true; };
$("cloudBtn").onclick = openCloud;
$("voiceTag").onclick = openCloud;
$("cloudClose").onclick = closeCloud;
// щелчок мимо окна и Esc — закрыть (если поверх не открыто окно входа или вопрос)
$("cloudModal").addEventListener("click", (e) => { if (e.target === $("cloudModal")) closeCloud(); });
document.addEventListener("keydown", (e) => {
  const above = ["loginModal", "askModal"].some((id) => !$(id).hidden);
  if (e.key === "Escape" && !$("cloudModal").hidden && !above) closeCloud();
});

/** Выбрать облако: копии новых видео пойдут туда. */
function chooseCloud(id) {
  if (id === storage) return;
  storage = id;
  api.setSettings({ storage: id });
  renderCloud();
}

/** Выход: если идут переводы — спросить (они будут отменены), потом выйти и обновить шапку. */
async function logoutFrom(btn, cloud) {
  const busy = [...cards.values()].filter((c) => c.state === "running" || c.state === "queued").length;
  if (busy) {
    const ok = await askUser({
      title: `Выйти из аккаунта ${cloud.who}?`,
      text: `Переводятся или ждут очереди: ${busy}. Они будут отменены — потом их можно запустить снова `
        + `уже с другим входом. Копии видео в облаке «${cloud.title}» этого аккаунта уберутся.`,
      buttons: [{ label: "Выйти", value: true, kind: "danger" }, { label: "Не выходить", value: null, kind: "ghost" }],
    });
    if (!ok) return;
    $("shutdownAfter").checked = false;
    await api.cancelAll();
  }
  btn.disabled = true;
  btn.textContent = "Выходим…";
  try {
    await api.cloudLogout(cloud.id);
  } finally {
    btn.disabled = false;
  }
  await refreshAccount();
}

// ---------- вход: одно окно для всех облаков ----------
let loginCloud = null; // облако, в которое сейчас входим
async function startLogin(cloud) {
  loginCloud = cloud;
  $("loginTitle").textContent = `Вход в ${cloud.who}`;
  $("loginWaitText").textContent = cloud.login === "code" ? "Получаем код…"
    : `В браузере открылась страница ${cloud.who}: войдите и разрешите Local VOT доступ к облаку.`;
  $("loginWaitText").className = cloud.login === "code" ? "muted" : "";
  $("loginNote").textContent = cloud.login === "browser"
    ? "Программа увидит в облаке только файлы, которые создаст сама. Пароль программа не видит."
    : "Пароль программа не видит.";
  $("loginModal").hidden = false;
  $("loginWait").hidden = false;
  $("loginCode").hidden = true;
  $("loginError").hidden = true;
  const r = await api.cloudLogin(cloud.id);
  if (loginCloud !== cloud) return; // вход отменили или начали другой
  loginCloud = null;
  if (r.ok) {
    $("loginModal").hidden = true;
    await refreshAccount();
  } else if (!/отмен/i.test(r.error)) {
    $("loginWait").hidden = true;
    $("loginCode").hidden = true;
    $("loginError").textContent = r.error;
    $("loginError").hidden = false;
  } else {
    $("loginModal").hidden = true;
  }
}

// код входа готов (облака со входом по коду): показать и открыть страницу
api.on("cloud:code", ({ id, userCode }) => {
  if (loginCloud?.id !== id) return;
  $("codeText").textContent = userCode;
  $("loginWait").hidden = true;
  $("loginCode").hidden = false;
});
$("openCodePage").onclick = () => api.openCodePage();
$("copyCode").onclick = () => navigator.clipboard.writeText($("codeText").textContent);
$("loginCancel").onclick = () => {
  loginCloud = null;
  api.cancelCloudLogin();
  $("loginModal").hidden = true;
};

// ---------- добавление видео ----------
let scanning = false;
api.on("jobs:scanning", ({ done, total }) => {
  $("scanText").textContent = `Проверяем дорожки · ${done} из ${total}`;
});
$("stopScan").onclick = () => api.stopScan();
export async function addFiles(paths) {
  if (!paths.length) return;
  await accountReady;
  if (!loggedIn) {
    // Даже до входа можно найти уже добавленный файл в сохранённой очереди.
    const known = new Map([...cards.values()].map(c => [c.file.toLowerCase(), c.id]));
    const hits = paths.map(p => known.get(p.toLowerCase())).filter(Boolean);
    showDuplicates([...new Set(hits)]);
    if (hits.length === paths.length) return;
    openCloud(); // сначала — вход в выбранное облако (или выбор другого)
    return;
  }
  await scanFiles(paths);
}

const basename = file => file.split(/[\\/]/).pop();
function trackSelect(review, selected) {
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Какую дорожку переводить");
  review.tracks.forEach((t, i) => {
    const title = [`№${i + 1}`, t.title, t.lang !== "und" && t.lang.toUpperCase(), t.codec.toUpperCase(),
      `${t.channels} кан.`].filter(Boolean).join(" · ");
    select.add(new Option(title, String(i)));
  });
  select.value = String(selected);
  return select;
}

function dubSelect(item, selected) {
  const dub = trackSelect(item, selected);
  dub.setAttribute("aria-label", "Какую дорожку заменить");
  dub.add(new Option("Не заменять встроенный звук", "-1"), 0);
  dub.value = String(selected);
  return dub;
}

function nearbyName(source, file) {
  const dir = file => file.slice(0, -basename(file).length).toLowerCase();
  return dir(file) === dir(source) ? basename(file) : file;
}

function sidecarSelect(review, file) {
  if (!review.sidecars?.length) return null;
  const select = document.createElement("select");
  select.className = "sidecar-select";
  select.add(new Option("Не заменять соседние дорожки", "-1"));
  review.sidecars.forEach((t, i) => {
    const option = new Option(nearbyName(file, t.file), String(i));
    option.title = t.file;
    select.add(option);
  });
  return select;
}

function showNearby(row, item) {
  if (!item.nearby?.length) return;
  const list = document.createElement("div");
  list.className = "review-nearby";
  for (const file of item.nearby) {
    const line = document.createElement("small");
    const name = document.createElement("bdi");
    name.textContent = nearbyName(item.file, file);
    name.title = file;
    line.append(name);
    if (!item.targets.some(t => t.file === file) && !item.sidecars?.some(t => t.file === file)) {
      line.append(" · Замена недоступна");
    }
    list.append(line);
  }
  row.querySelector(".review-tags").after(list);
}

async function reviewImports({ review, count }) {
  const list = document.createElement("div");
  list.className = "review-list";
  const actions = document.createElement("div");
  actions.className = "review-actions";
  const rowsInBatch = count > 1;
  const rows = review.map(item => {
    const row = document.createElement("div");
    row.className = "review-item";
    row.innerHTML = `<strong></strong><small class="review-tags"></small><div class="review-selects">
      <label>Какую дорожку переводить</label><label>Что сделать<select class="review-mode">
      <option value="copy">Сохранить отдельно</option><option value="renew">Заменить перевод</option>
      <option value="skip">Пропустить</option></select></label></div><small class="review-detail"></small>`;
    const name = row.querySelector("strong");
    name.textContent = basename(item.file);
    name.title = item.file;
    row.querySelector(".review-tags").textContent = item.labels.join(" · ");
    showNearby(row, item);
    const track = trackSelect(item, item.track);
    if (!item.tracks.length) track.add(new Option("Не удалось прочитать звук", "0"));
    row.querySelector("label").append(track);
    const mode = row.querySelector(".review-mode");
    const detail = row.querySelector(".review-detail");
    if (item.translated && rowsInBatch) mode.value = "skip";
    const sidecar = sidecarSelect(item, item.file);
    if (sidecar) {
      const label = document.createElement("label");
      label.className = "replace-stream";
      label.append("Заменить дорожку рядом", sidecar);
      detail.before(label);
    }
    const embedded = item.targets.find(t => t.embedded);
    const dub = embedded && dubSelect(item, embedded.dub);
    if (embedded) {
      const label = document.createElement("label");
      label.className = "replace-stream";
      label.append("При замене обновить", dub);
      detail.before(label);
    }
    const update = () => {
      if (sidecar && mode.value !== "renew") sidecar.value = "-1";
      const selected = sidecar && item.sidecars[Number(sidecar.value)];
      if (embedded) {
        dub.disabled = Boolean(selected);
        for (const opt of dub.options) opt.disabled = opt.value === track.value;
        if (dub.value === track.value) dub.value = "-1";
      }
      const targets = selected ? [selected] : item.targets.filter(t => !t.embedded || Number(dub.value) >= 0);
      mode.options[1].disabled = !targets.length;
      if (!targets.length && mode.value === "renew") mode.value = "copy";
      track.disabled = mode.value === "skip" || item.tracks.length < 2;
      detail.classList.toggle("replacing", mode.value === "renew");
      detail.textContent = sidecar && !selected && mode.value !== "renew"
        ? (mode.value === "skip" ? "Не добавлять в очередь. " : "Сохранить отдельно. ") + "Для замены выберите одну из соседних дорожек."
        : mode.value === "skip" ? "Не добавлять в очередь" : mode.value === "renew"
        ? "После проверки нового перевода заменим " + targets.map(t => t.embedded
          ? `дорожку №${Number(dub.value) + 1} в этом видео` : `«${nearbyName(item.file, t.file)}»`).join(", ")
        : !item.tracks.length ? "Проверьте файл. Замена недоступна."
        : !targets.length && item.nearby?.length ? "Безопасная замена недоступна. Соседние файлы останутся на месте."
        : item.tracks.length === 1 && (item.tagged || !item.targets.length)
          ? "В видео одна дорожка. Если голос уже сведён с оригиналом, разделить их нельзя."
          : !targets.length && embedded ? "Для замены укажите отдельную дорожку со старым переводом."
          : !targets.length && item.translated ? "Не нашли однозначного совпадения. Старые файлы останутся на месте."
          : "Старые файлы останутся на месте.";
      detail.title = targets.map(t => t.file).join("\n");
    };
    track.onchange = mode.onchange = update;
    if (sidecar) sidecar.onchange = () => {
      mode.value = sidecar.value === "-1" ? "copy" : "renew";
      update();
    };
    if (dub) dub.onchange = () => { if (mode.value === "skip") mode.value = "copy"; update(); };
    update();
    list.append(row);
    return { mode, track, dub, sidecar, update };
  });
  if (rows.length > 1) {
    actions.textContent = "Для всех";
    for (const [label, value] of [["Заменить, где возможно", "renew"], ["Отдельно", "copy"], ["Пропустить", "skip"]]) {
      const button = document.createElement("button");
      button.className = "btn btn-small btn-ghost";
      button.textContent = label;
      button.onclick = () => {
        for (const r of rows) {
          const needsChoice = r.sidecar?.value === "-1";
          r.mode.value = value === "renew" && (needsChoice || r.mode.options[1].disabled) ? "skip" : value;
          r.update();
        }
      };
      actions.append(button);
    }
  }
  const ok = await askUser({
    title: "Дорожки и повторный перевод",
    text: `Проверьте выбор для ${review.length} из ${count} видео. Эти видео будут ждать старта. `
      + "При замене прежняя версия уйдёт в Корзину только после проверки новой.",
    extra: [actions, list],
    buttons: [{ label: "Добавить в очередь", value: true }, { label: "Отмена", kind: "ghost", value: false }],
  });
  return ok ? rows.map(r => ({ mode: r.mode.value, track: Number(r.track.value),
    dub: Number(r.dub?.value ?? -1), sidecar: Number(r.sidecar?.value ?? -1) })) : null;
}

export async function scanFiles(paths) {
  if (scanning) return showAddNote("Дождитесь окончания проверки или отмените её.", true);
  scanning = true;
  $("scanStatus").hidden = false;
  $("scanText").textContent = "Ищем видео и звуковые дорожки…";
  let result;
  try {
    result = await api.addJobs(paths);
    $("scanStatus").hidden = true;
    if (result.review) result = await api.confirmJobs(result.id, await reviewImports(result));
  } catch {
    return showAddNote("Не удалось проверить видео. Проверьте доступ к файлам.", true);
  } finally {
    scanning = false;
    $("scanStatus").hidden = true;
  }
  if (result.cancelled) return;
  const { added, note, error, duplicateIds } = result;
  for (const job of added) createCard(job);
  updateCount();
  showDuplicates(duplicateIds);
  showAddNote(error || note, Boolean(error));
  // новые видео встают в конец списка — показываем их, чтобы не искать
  const fresh = added.map((j) => cards.get(j.id)?.node).filter(Boolean);
  fresh[0]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  for (const node of fresh) node.classList.add("fresh");
  if (fresh.length) setTimeout(() => {
    for (const node of fresh) node.classList.remove("fresh");
  }, 1800);
}

// Панель остаётся видна даже в середине большой очереди. Ищем по id, а не по позиции после сортировки.
let duplicateIds = [];
let duplicateIndex = 0;
let located, highlightTimer;
function showDuplicates(ids) {
  duplicateIds = ids.filter(id => cards.has(id));
  duplicateIndex = 0;
  located?.classList.remove("located");
  located = null;
  $("duplicates").hidden = !duplicateIds.length;
  if (!duplicateIds.length) return;
  $("findDuplicate").textContent = "Показать";
  displayDuplicate();
  $("duplicates").scrollIntoView({ block: "nearest", behavior: "instant" });
}
function displayDuplicate() {
  const name = cards.get(duplicateIds[duplicateIndex]).node.querySelector(".job-name");
  $("duplicateCount").textContent = duplicateIds.length > 1
    ? `Уже в очереди · ${duplicateIndex + 1} из ${duplicateIds.length}` : "Видео уже в очереди";
  $("duplicateName").textContent = name.textContent;
  $("duplicateName").title = name.title;
}
$("dismissDuplicates").onclick = () => showDuplicates([]);
$("findDuplicate").onclick = () => {
  if (!duplicateIds.length) return;
  if (located) duplicateIndex = (duplicateIndex + 1) % duplicateIds.length;
  displayDuplicate();
  if (duplicateIds.length > 1) $("findDuplicate").textContent = "Следующее";
  located?.classList.remove("located");
  located = cards.get(duplicateIds[duplicateIndex]).node;
  located.classList.add("located");
  located.style.scrollMarginTop = `${$("queueBar").offsetHeight + 60}px`;
  located.scrollIntoView({ block: "start", behavior: "instant" });
  clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => located?.classList.remove("located"), 3000);
};

// итог добавления («пропущено: уже переведены…», «не подходит: …») — на время вместо подсказки
const ADD_HINT = $("addNote").textContent;
let addNoteTimer = null;
function showAddNote(text, isError = false) {
  clearTimeout(addNoteTimer);
  $("addNote").textContent = text || ADD_HINT;
  $("addNote").classList.toggle("added", Boolean(text) && !isError);
  $("addNote").classList.toggle("add-error", isError);
  if (text) addNoteTimer = setTimeout(() => showAddNote(""), isError ? 30_000 : 12_000);
}

// Большая и компактная зоны принимают файлы одинаково. Их высота не меняет длину списка.
for (const ev of ["dragover", "drop"]) document.addEventListener(ev, (e) => e.preventDefault());
for (const dz of [$("dropzone"), $("quickDrop")]) {
  dz.onclick = async () => addFiles(await api.pickVideos());
  dz.addEventListener("dragenter", () => dz.classList.add("over"));
  dz.addEventListener("dragleave", () => dz.classList.remove("over"));
  dz.addEventListener("drop", (e) => {
    dz.classList.remove("over");
    addFiles([...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean));
  });
}
$("quickFolder").onclick = $("pickVideoFolder").onclick = async () => addFiles(await api.pickVideoFolder());

// ---------- карточки заданий ----------
const visibleThumbs = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    visibleThumbs.unobserve(target);
    const thumb = target.querySelector(".job-thumb");
    api.jobThumb(target.dataset.id).then((url) => {
      if (!url || !target.isConnected) return;
      const img = thumb.querySelector("img");
      img.src = url;
      img.hidden = false;
    }).finally(() => thumb.classList.remove("loading"));
  }
}, { root: document.querySelector(".work"), rootMargin: "600px" });

// Одинаковые для всех карточек списки и шаги строим только один раз.
function prepareCardTemplate() {
  fillLangSelect($("jobTpl").content.querySelector(".job-lang"));
  const ol = $("jobTpl").content.querySelector(".steps");
  for (const s of STEPS) {
    const li = document.createElement("li");
    li.className = "step";
    li.innerHTML = '<span class="mark"></span><div><div class="step-title"></div><div class="step-detail"></div><div class="bar" hidden><i></i></div></div>';
    li.querySelector(".step-title").textContent = s.title;
    ol.append(li);
    li.dataset.step = s.id;
  }
}

function setupReview(card, job, showNote) {
  const { review } = job;
  const row = document.createElement("div");
  row.className = "audio-source";
  for (const text of review.labels) {
    const tag = document.createElement("span");
    tag.className = "track-tag";
    tag.textContent = text;
    row.append(tag);
  }
  const field = (text, select) => {
    const label = document.createElement("label");
    label.append(text, select);
    row.append(label);
    return label;
  };
  const source = review.tracks.length > 1 ? trackSelect(review, job.track) : null;
  if (source) field("Переводить", source);
  const embedded = review.targets.find(t => t.embedded);
  const hasExternal = review.targets.some(t => !t.embedded);
  const sidecar = sidecarSelect(review, job.file);
  const initialDub = job.renew?.length && (review.sidecar ?? -1) < 0
    ? job.renew.find(t => t.embedded)?.dub ?? -1
    : review.dub ?? embedded?.dub ?? -1;
  const dub = embedded ? dubSelect(review, initialDub) : null;
  const mode = document.createElement("select");
  mode.className = "job-mode";
  mode.add(new Option("Сохранить отдельно", "copy"));
  mode.add(new Option("Заменить перевод", "renew"));
  mode.add(new Option("Пропустить", "skip"));
  const action = field("Что сделать", mode);
  const nearby = sidecar && field("Заменить дорожку рядом", sidecar);
  const replace = dub && field("При замене обновить", dub);
  card.renewLabel = document.createElement("span");
  card.renewLabel.className = "renew-detail";
  row.append(card.renewLabel);
  card.node.querySelector(".job-controls").after(row);
  card.canReview = job.canReview;
  card.renew = job.renew ?? [];
  let track = job.track, selected = initialDub;
  card.refreshReview = (choice) => {
    if (choice) {
      track = choice.track;
      selected = choice.dub;
      review.sidecar = choice.sidecar;
      card.renew = choice.renew;
      card.save = choice.save;
    }
    const editable = card.canReview && ["idle", "queued", "skipped"].includes(card.state);
    action.hidden = !editable;
    mode.value = card.state === "skipped" ? "skip" : card.renew.length ? "renew" : "copy";
    const manual = review.sidecar >= 0;
    mode.options[1].disabled = !manual && !hasExternal && (!dub || selected < 0 || selected === track);
    if (sidecar) {
      nearby.hidden = !editable;
      sidecar.value = String(review.sidecar ?? -1);
      sidecar.title = review.sidecars[review.sidecar]?.file ?? "Выбор файла включит замену только этой дорожки";
    }
    if (source) {
      source.disabled = !editable || mode.value === "skip";
      source.value = String(track);
      for (const opt of source.options) opt.disabled = card.renew.some(t => t.embedded && t.dub === Number(opt.value));
    }
    if (dub) {
      replace.hidden = !editable || mode.value === "skip" || manual;
      dub.value = String(selected);
      for (const opt of dub.options) opt.disabled = Number(opt.value) === track;
    }
  };
  const change = async (event) => {
    const track = Number(source?.value ?? 0);
    let target = Number(dub?.value ?? -1);
    if (track === target) target = -1;
    const index = Number(sidecar?.value ?? -1);
    if (event.target === sidecar) mode.value = index < 0 ? "copy" : "renew";
    if (index < 0 && !hasExternal && target < 0 && mode.value === "renew") mode.value = "copy";
    const error = await api.setJobReview(card.id, { mode: mode.value, track, dub: target, sidecar: index });
    if (error) card.refreshReview();
    showNote(error);
  };
  mode.onchange = change;
  if (sidecar) sidecar.onchange = change;
  if (source) source.onchange = change;
  if (dub) dub.onchange = change;
}

function createCard(job) {
  const node = $("jobTpl").content.firstElementChild.cloneNode(true);
  node.querySelector(".job-name").textContent = job.name;
  node.querySelector(".job-name").title = job.file;
  node.querySelector(".job-path").textContent = job.file;
  // миниатюра, как в проводнике; клик — открыть видео в плеере
  const thumb = node.querySelector(".job-thumb");
  thumb.onclick = () => api.openVideo(card.id);
  visibleThumbs.observe(node);
  const steps = {};
  for (const li of node.querySelector(".steps").children) steps[li.dataset.step] = li;
  node.dataset.id = job.id;
  const card = { id: job.id, file: job.file, node, steps, state: job.state, lively: job.lively, lang: job.lang,
    voiceUsed: job.voiceUsed ?? null, langUsed: job.langUsed ?? null };

  updateSize(card, job.bytes);
  const toggle = node.querySelector(".job-lively");
  const langSelect = node.querySelector(".job-lang");
  const note = node.querySelector(".job-note");
  const showNote = (text) => { note.textContent = text; note.hidden = !text; };
  toggle.checked = Boolean(job.lively);
  langSelect.value = job.lang;
  toggle.onchange = () => {
    card.lively = toggle.checked;
    api.setJobVoice(card.id, card.lively);
    showNote("");
    refreshActions(card);
  };
  langSelect.onchange = () => {
    card.lang = langSelect.value;
    api.setJobLang(card.id, card.lang);
    showNote("");
    refreshActions(card);
  };
  node.querySelector(".job-folder").onclick = () => api.showSource(card.id);
  if (job.review) setupReview(card, job, showNote);
  setupSave(card, job.save ?? null);
  node.querySelector(".job-cancel").onclick = () => api.cancelJob(card.id);
  node.querySelector(".job-start").onclick = () => api.startJob(card.id);
  node.querySelector(".job-retranslate").onclick = () => api.retranslate(card.id);
  node.querySelector(".job-remux").onclick = () => api.remux(card.id);

  const remove = async () => {
    if (await api.removeJob(card.id)) dropCard(card);
  };
  node.querySelector(".job-remove").onclick = remove;
  node.querySelector(".job-drop").onclick = remove;
  setupDrag(card);

  $("emptyHint").hidden = true;
  $("jobs").append(node);
  cards.set(job.id, card);
  for (const [step, st] of Object.entries(job.steps ?? {})) {
    updateStep(card, { step, state: st.state ?? undefined, detail: st.detail, title: st.title });
  }
  applyUpdate(card, { state: job.state, outputs: job.outputs, outputBytes: job.outputBytes,
    hasTranslation: job.hasTranslation, preview: job.preview, error: job.state === "error" ? job.error : "" });
  for (const u of early.get(job.id) ?? []) applyUpdate(card, u);
  early.delete(job.id);
}

function setState(card, state, choice) {
  card.state = state;
  card.refreshReview?.(choice);
  card.node.dataset.state = state;
  const badge = card.node.querySelector(".badge");
  badge.textContent = STATE_LABEL[state] ?? state;
  badge.className = `badge ${state}`;
  const active = ["queued", "running"].includes(state);
  card.node.querySelector(".job-cancel").hidden = !active;
  card.node.querySelector(".job-start").hidden = state !== "idle";
  card.node.querySelector(".job-drop").hidden = state !== "idle" && state !== "skipped";
  // пока идёт перевод, голос и язык уже выбраны — переключатели заморожены
  card.node.querySelector(".job-lively").disabled = state === "running";
  card.node.querySelector(".job-lang").disabled = state === "running";
  if (state === "running") card.node.querySelector(".job-note").hidden = true;
  if (choice) renderSave(card);
  else lockSave(card);
  // пока видео переводится или пересобирается заново, слушать нечего — прячем
  if (active && card.preview) card.stopPreview();
  refreshActions(card);
}

// Плеер, ползунки и обработчики нужны только после получения звука.
function createPreview(card) {
  const { node } = card;
  const box = $("previewTpl").content.firstElementChild.cloneNode(true);
  node.querySelector(".job-actions").before(box);
  card.preview = box;
  // предпрослушивание: кусок звука с настройками этого видео, собирается за доли секунды
  const pos = node.querySelector(".preview-pos");
  const pTime = node.querySelector(".preview-time");
  const pPlay = node.querySelector(".preview-play");
  const pAudio = node.querySelector(".preview-audio");
  const pStatus = node.querySelector(".preview-status");
  pos.oninput = () => { pTime.textContent = fmtTime(Number(pos.value)); };
  let previewReq = 0; // ответ на устаревший запрос (ползунок уже сдвинули ещё раз) не проигрываем
  const playPreview = async () => {
    clearTimeout(replayTimer);
    if (!node.isConnected || box.hidden) return;
    const req = ++previewReq;
    pStatus.textContent = "Готовим звук…";
    pPlay.disabled = true;
    const r = await api.preview(card.id, Number(pos.value)).catch(() => ({ error: "Не удалось подготовить звук" }));
    if (req !== previewReq) return;
    pPlay.disabled = false;
    if (!r.ok) {
      pStatus.textContent = r.error;
      return;
    }
    if (card.previewUrl) URL.revokeObjectURL(card.previewUrl);
    card.previewUrl = URL.createObjectURL(new Blob([r.data], { type: "audio/mp4" }));
    pAudio.src = card.previewUrl;
    pAudio.hidden = false;
    pAudio.play().catch(() => { if (req === previewReq) pStatus.textContent = "Нажмите кнопку воспроизведения"; });
    pStatus.textContent = `${fmtTime(r.start)}–${fmtTime(r.start + 20)} · ${r.note}`;
  };
  pPlay.onclick = playPreview;

  // звук этого видео: меняете ползунок — через полсекунды кусок сам звучит заново с того же места
  const snd = {
    orig: node.querySelector(".snd-orig"), origVal: node.querySelector(".snd-orig-val"),
    voice: node.querySelector(".snd-voice"), voiceVal: node.querySelector(".snd-voice-val"),
    auto: node.querySelector(".snd-auto"), modes: [...node.querySelectorAll(".snd-mode")],
  };
  let replayTimer = null;
  const changeSound = (patch) => {
    card.sound = { ...card.sound, ...patch };
    previewReq++;
    api.setJobSound(card.id, patch);
    renderSound(card);
    clearTimeout(replayTimer);
    replayTimer = setTimeout(playPreview, 450);
  };
  snd.orig.oninput = () => { snd.origVal.textContent = `${snd.orig.value} %`; };
  snd.orig.onchange = () => changeSound({ originalVolume: Number(snd.orig.value) });
  snd.voice.oninput = () => { snd.voiceVal.textContent = `${Math.round(snd.voice.value * 100)} %`; };
  snd.voice.onchange = () => changeSound({ voiceGain: Number(snd.voice.value) });
  snd.auto.onchange = () => changeSound({ autoLevel: snd.auto.checked });
  for (const b of snd.modes) {
    b.onclick = () => { if (card.sound?.mixMode !== b.dataset.mode) changeSound({ mixMode: b.dataset.mode }); };
  }
  node.querySelector(".snd-save").onclick = () => api.remux(card.id);
  card.stopPreview = () => {
    clearTimeout(replayTimer);
    previewReq++;
    box.hidden = true;
    pPlay.disabled = false;
    pStatus.textContent = "";
    if (!card.previewUrl) return;
    pAudio.pause();
    pAudio.removeAttribute("src");
    pAudio.load();
    pAudio.hidden = true;
    URL.revokeObjectURL(card.previewUrl);
    card.previewUrl = null;
  };
  return box;
}

/** Показать блок прослушивания: ползунок по длине видео, по умолчанию — с первой фразы перевода. */
function setupPreview(card, info) {
  if (!info) {
    card.stopPreview?.();
    return;
  }
  const box = card.preview ?? createPreview(card);
  box.hidden = false;
  const pos = box.querySelector(".preview-pos");
  const maxStart = Math.max(0, Math.floor(info.duration - info.length));
  pos.max = String(maxStart);
  if (!card.previewPlaced) {
    pos.value = String(Math.min(maxStart, Math.floor(info.start)));
    card.previewPlaced = true;
  }
  box.querySelector(".preview-time").textContent = fmtTime(Number(pos.value));
  card.sound = info.sound;
  card.savedSound = info.savedSound;
  renderSound(card);
}

const sameSound = (a, b) => a.mixMode === b.mixMode && a.originalVolume === b.originalVolume
  && Math.abs(a.voiceGain - b.voiceGain) < 0.001 && a.autoLevel === b.autoLevel;

/** Ползунки звука — по настройкам видео; «Звук изменён», если он отличается от сохранённого в файлах. */
function renderSound(card) {
  const s = card.sound;
  if (!s) return;
  const q = (sel) => card.node.querySelector(sel);
  q(".snd-orig").value = String(s.originalVolume);
  q(".snd-orig-val").textContent = `${s.originalVolume} %`;
  q(".snd-voice").value = String(s.voiceGain);
  q(".snd-voice-val").textContent = `${Math.round(s.voiceGain * 100)} %`;
  q(".snd-auto").checked = Boolean(s.autoLevel);
  for (const b of card.node.querySelectorAll(".snd-mode")) {
    b.classList.toggle("on", b.dataset.mode === s.mixMode);
    b.setAttribute("aria-pressed", String(b.dataset.mode === s.mixMode));
  }
  q(".snd-orig").title = s.mixMode === "constant" ? "Громкость оригинала всё время" : "Громкость оригинала, пока звучит перевод";
  q(".sound-dirty").hidden = !card.savedSound || sameSound(s, card.savedSound);
}

// ---------- что сохранять для видео ----------
// Пока в карточке ничего не меняли (card.save = null), видео сохраняется как отмечено в настройках справа
// и следует за ними; поменяли — у видео свой набор (главный процесс хранит его в job.save).
const SAVE_KEYS = ["saveVideo", "videoFormat", "embedSubs", "saveAudio", "saveVoice", "saveSubs"];
const saveDefaults = {}; // как отмечено в настройках справа (заполняет initSettings)
const effectiveSave = (card) => card.save ?? saveDefaults;

function setupSave(card, save) {
  const row = card.node.querySelector(".save-row");
  card.save = save;
  card.saveEls = { row, opts: [...row.querySelectorAll(".save-opt")], format: row.querySelector(".save-format"),
    warn: row.querySelector(".save-warn"), label: row.querySelector(".save-label"), reset: row.querySelector(".save-reset") };
  const change = async (patch) => {
    card.save = await api.setJobSave(card.id, patch);
    renderSave(card);
    // у готового видео файлы уже записаны — новый набор появится после «Пересобрать видео»
    if (card.hasTranslation && ["done", "error", "cancelled"].includes(card.state)) {
      const note = card.node.querySelector(".job-note");
      note.textContent = "Чтобы сохранить по-новому, нажмите «Пересобрать видео» — Яндекс заново не понадобится.";
      note.hidden = false;
    }
  };
  for (const b of card.saveEls.opts) b.onclick = () => change({ [b.dataset.key]: !effectiveSave(card)[b.dataset.key] });
  card.saveEls.format.onchange = () => change({ videoFormat: card.saveEls.format.value });
  card.saveEls.reset.onclick = () => change(null);
  renderSave(card);
}

let saveFrame = null;
function refreshSaveDefaults() {
  saveFrame ??= requestAnimationFrame(() => {
    saveFrame = null;
    for (const card of cards.values()) if (!card.save) renderSave(card);
  });
}

function renderSave(card) {
  const s = effectiveSave(card);
  const { row, opts, format, warn, label, reset } = card.saveEls;
  for (const b of opts) {
    const on = Boolean(s[b.dataset.key]);
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
  format.value = s.videoFormat ?? "source";
  const nothing = !s.saveVideo && !s.saveAudio && !s.saveVoice && !s.saveSubs;
  // своё для этого видео — подсвечена подпись «Сохранить» и есть «Сбросить»; как в настройках — ничего лишнего
  row.classList.toggle("own", Boolean(card.save));
  label.title = card.save ? "Для этого видео выбрано своё — не как в настройках справа"
    : "Как в настройках справа. Нажмите на пункт, чтобы поменять только для этого видео";
  warn.hidden = !nothing;
  reset.hidden = !card.save;
  lockSave(card);
}

/** Сохранение уже идёт — менять поздно (после него снова можно: для «Пересобрать видео»). */
function lockSave(card) {
  if (!card.saveEls) return;
  const save = card.steps.save;
  const saving = card.state === "running" && (save.classList.contains("active") || save.classList.contains("done"));
  const s = effectiveSave(card);
  for (const b of card.saveEls.opts) b.disabled = saving || (b.dataset.key === "embedSubs" && !s.saveVideo);
  if (card.renewLabel) {
    const active = card.renew?.filter(t => s[t.kind]) ?? [];
    card.renewLabel.textContent = active.length ? "После проверки заменим " + active.map(t =>
      t.embedded ? `дорожку №${t.dub + 1}` : nearbyName(card.file, t.file)).join(", ")
      : card.renew?.length ? "Замены не будет. Выберите нужный файл в строке «Сохранить»." : "";
    card.renewLabel.title = active.map(t => t.file).join("\n");
  }
  card.saveEls.format.disabled = saving || !s.saveVideo || Boolean(card.renew?.some(t => t.kind === "saveVideo"));
  card.saveEls.reset.disabled = saving;
  card.saveEls.row.title = saving ? "Видео уже сохраняется — поменять можно будет после, для «Пересобрать видео»" : "";
}

/**
 * Кнопка у готового видео: те же голос и язык — «Перевести заново» (ещё один запрос, вдруг выйдет
 * лучше); голос или язык поменяли после перевода — «Пересоздать» с новыми.
 */
function refreshActions(card) {
  const finished = ["done", "error", "cancelled"].includes(card.state);
  card.node.querySelector(".job-actions").hidden = !finished;
  if (!finished) return;
  const localRetry = card.hasTranslation && card.state === "error" && card.steps.save.classList.contains("error");
  card.node.querySelector(".job-remux-row").hidden = !card.hasTranslation;
  const remux = card.node.querySelector(".job-remux");
  remux.classList.toggle("btn-ghost", !localRetry);
  remux.textContent = localRetry ? "Повторить сохранение" : "Пересобрать видео";
  const btn = card.node.querySelector(".job-retranslate");
  const hint = card.node.querySelector(".job-hint");
  btn.classList.toggle("btn-ghost", localRetry);
  if (localRetry) {
    btn.textContent = "Перевести заново";
    hint.textContent = "Новый запрос к Яндексу. Если нужен только файл, нажмите «Повторить сохранение».";
    return;
  }
  const done = card.state === "done" && card.voiceUsed !== null;
  const voiceChanged = done && card.lively !== card.voiceUsed;
  const langChanged = done && card.langUsed !== null && card.lang !== card.langUsed;
  if (voiceChanged || langChanged) {
    const parts = [`${card.lively ? "живые" : "обычные"} голоса`];
    if (langChanged) parts.push(langName(card.lang).toLowerCase());
    btn.textContent = `Пересоздать: ${parts.join(" · ")}`;
    hint.textContent = "Новый перевод с выбранными голосом и языком, прежний файл останется";
  } else {
    btn.textContent = card.state === "done" ? "Перевести заново" : "Попробовать снова";
    hint.textContent = card.state === "done"
      ? "Новый запрос к Яндексу — иногда второй перевод выходит лучше. Прежняя версия уйдёт в Корзину"
      : "";
  }
}

/** Повторный запуск: шаги снова «не начаты», прежние результаты остаются в списке. */
function resetSteps(card) {
  for (const [id, li] of Object.entries(card.steps)) {
    li.classList.remove("active", "done", "error", "cancelled");
    li.querySelector(".step-title").textContent = STEPS.find((s) => s.id === id)?.title ?? "";
    li.querySelector(".step-detail").textContent = "";
    li.querySelector(".bar").hidden = true;
  }
  card.node.querySelector(".job-error").hidden = true;
}

function updateStep(card, { step, state, progress, detail, title }) {
  const li = card.steps[step];
  if (!li) return;
  if (title) li.querySelector(".step-title").textContent = title; // «Загрузка на Google Диск» — облако этого видео
  if (state) {
    li.classList.remove("active", "done", "error", "cancelled");
    li.classList.add(state);
  }
  if (detail !== undefined) li.querySelector(".step-detail").textContent = detail;
  const bar = li.querySelector(".bar");
  if (progress !== undefined && li.classList.contains("active")) {
    bar.hidden = progress === null;
    bar.classList.toggle("unknown", progress === -1);
    bar.firstElementChild.style.width = progress === -1 ? "32%" : `${Math.floor(progress * 100)}%`;
  }
  if (state && state !== "active") bar.hidden = true;
  if (step === "save" && state) lockSave(card);
  if (state === "active" && card.state === "running") {
    card.node.querySelector(".badge").textContent = {
      light: "Подготовка", upload: "Загрузка", translate: "Перевод", cleanup: "Закрытие ссылки", save: "Сохранение",
    }[step] ?? STATE_LABEL.running;
  }
}

/** Все файлы видео (главный процесс присылает полный список: прежняя версия могла уйти в Корзину). */
function showOutputs(card, outputs, sizes) {
  const box = card.node.querySelector(".outputs");
  box.replaceChildren();
  box.hidden = !outputs.length;
  for (const [index, p] of outputs.entries()) {
    const row = document.createElement("div");
    row.className = "output";
    const fileName = p.split(/[\\/]/).pop();
    const ext = document.createElement("span");
    ext.className = "ext";
    ext.textContent = (fileName.match(/\.([^.]+)$/)?.[1] ?? "").toUpperCase();
    const name = document.createElement("span");
    name.className = "file";
    name.textContent = fileName;
    name.title = p;
    const btn = document.createElement("button");
    btn.className = "btn btn-small btn-ghost";
    btn.textContent = "Показать в папке";
    btn.onclick = () => api.showItem(p);
    const info = document.createElement("span");
    info.className = "output-info";
    const size = document.createElement("span");
    size.className = "output-size";
    if (sizes) displaySize(size, sizes[index]);
    info.append(name, size);
    row.append(ext, info, btn);
    box.append(row);
  }
}

// место на Диске в шапке: копии загружаются по ходу очереди — обновляем, когда видео закончило
// (не чаще раза в несколько секунд: в длинной очереди видео заканчивают пачками)
let accountTimer = null;
const refreshAccountSoon = () => {
  clearTimeout(accountTimer);
  accountTimer = setTimeout(() => refreshAccount().catch(() => {}), 3000);
};

api.on("job:update", (u) => {
  if (loggedIn && ["done", "error"].includes(u.state) && !u.step) refreshAccountSoon();
  const card = cards.get(u.id);
  if (!card) {
    early.set(u.id, [...(early.get(u.id) ?? []), u]);
    return;
  }
  applyUpdate(card, u);
});

// шапка очереди пересчитывается один раз за кадр, сколько бы событий ни пришло
let countQueued = false;
function updateCount() {
  if (countQueued) return;
  countQueued = true;
  requestAnimationFrame(() => {
    countQueued = false;
    renderCount();
  });
}

function displaySize(el, bytes) {
  el.textContent = formatSize(bytes);
  el.title = sizeTitle(bytes);
}
function updateSize(card, bytes) {
  card.bytes = bytes;
  displaySize(card.node.querySelector(".job-size"), bytes);
}

function applyUpdate(card, u) {
  if (u.bytes !== undefined && card.bytes !== u.bytes) {
    updateSize(card, u.bytes);
    updateCount();
  }
  if (u.renew) card.renew = u.renew;
  if (u.canReview !== undefined) card.canReview = u.canReview;
  if (u.reset) resetSteps(card);
  if (u.voiceUsed !== undefined) card.voiceUsed = u.voiceUsed;
  if (u.langUsed !== undefined) card.langUsed = u.langUsed;
  // Яндекс мог уточнить язык во время перевода.
  if (u.lively !== undefined && u.lively !== card.lively) {
    card.lively = u.lively;
    card.node.querySelector(".job-lively").checked = u.lively;
  }
  if (u.lang !== undefined && u.lang !== card.lang) {
    card.lang = u.lang;
    card.node.querySelector(".job-lang").value = u.lang;
  }
  if (u.hasTranslation !== undefined) card.hasTranslation = u.hasTranslation;
  if (u.preview !== undefined && !["queued", "running"].includes(u.state)) setupPreview(card, u.preview);
  if (u.state && !u.step) setState(card, u.state, u.choice);
  if (u.step) updateStep(card, u);
  if (u.outputs) showOutputs(card, u.outputs, u.outputBytes);
  else if (u.outputBytes?.length) {
    card.node.querySelectorAll(".output-size").forEach((el, i) => displaySize(el, u.outputBytes[i]));
  }
  if (u.note !== undefined) {
    const el = card.node.querySelector(".job-note");
    el.textContent = u.note;
    el.hidden = !u.note;
  }
  if (u.error) {
    const el = card.node.querySelector(".job-error");
    el.textContent = u.error;
    el.hidden = Object.values(card.steps).some((li) => li.classList.contains("error")
      && li.querySelector(".step-detail").textContent === u.error);
  }
  if (u.state && !u.step) updateCount();
}

/** Шапка очереди: сколько видео и в каком они состоянии, полоса готовности, какие кнопки нужны. */
let paused = false;
let lastCount = "";
function renderCount() {
  const by = {};
  for (const c of cards.values()) by[c.state] = (by[c.state] ?? 0) + 1;
  const count = (...states) => states.reduce((n, st) => n + (by[st] ?? 0), 0);
  // ничего не поменялось (идёт только прогресс внутри шагов) — шапку не трогаем
  const size = queueSize(cards.values(), cards.size);
  const key = JSON.stringify([by, paused, size]);
  if (key === lastCount) return;
  lastCount = key;
  $("queueSize").hidden = !size;
  $("queueSize").textContent = size;
  const total = cards.size - count("skipped");
  const done = count("done");
  const parts = [
    ["run", count("running"), "в работе"],
    ["wait", count("queued"), "в очереди"],
    ["idle", count("idle"), count("idle") % 10 === 1 && count("idle") % 100 !== 11 ? "ждёт запуска" : "ждут запуска"],
    ["err", count("error"), "с ошибкой"],
    ["off", count("cancelled"), "отменено"],
    ["off", count("skipped"), "пропущено"],
  ].filter(([, n]) => n > 0);
  const stats = $("queueStats");
  stats.hidden = cards.size === 0;
  stats.replaceChildren();
  const main = document.createElement("span");
  main.className = "qs-main";
  main.innerHTML = `<b></b> из <b></b> готово`;
  main.children[0].textContent = done;
  main.children[1].textContent = total;
  if (total) stats.append(main);
  for (const [kind, n, label] of parts) {
    const chip = document.createElement("span");
    chip.className = `qs-chip ${kind}`;
    chip.textContent = `${n} ${label}`;
    stats.append(chip);
  }
  // полоса: готово (зелёный) · в работе (переливается) · с ошибкой (красный); остальное — ещё впереди
  const bar = $("queueProgress");
  bar.hidden = total === 0;
  const width = (n) => `${total ? (n / total) * 100 : 0}%`;
  bar.querySelector(".qp-seg.done").style.width = width(done);
  bar.querySelector(".qp-seg.run").style.width = width(count("running"));
  bar.querySelector(".qp-seg.err").style.width = width(count("error"));
  $("queuePct").textContent = total ? `${Math.round((done / total) * 100)}%` : "";

  const idle = count("idle");
  $("startAll").hidden = idle === 0;
  $("startAll").textContent = paused ? `В очередь (${idle})` : idle > 1 ? `▶ Запустить все (${idle})` : "▶ Запустить";
  const pause = $("pauseQueue");
  pause.hidden = $("cancelAll").hidden = count("queued", "running") === 0;
  pause.classList.toggle("btn-quiet", !paused);
  pause.textContent = paused ? "▶ Продолжить" : "Ⅱ Пауза";
  pause.title = paused ? "Возобновить запуск видео" : "Закончить начатые видео и пока не брать следующие";
  $("pauseStatus").hidden = !paused;
  $("pauseStatus").textContent = count("running")
    ? "Пауза. Начатые видео завершатся, остальные подождут."
    : "Очередь на паузе до нажатия «Продолжить».";
  $("clearList").hidden = cards.size === count("running");
}
function showPause(on) {
  paused = Boolean(on);
  document.body.classList.toggle("paused", paused);
  $("shutdownAfter").disabled = paused;
  if (paused) $("shutdownAfter").checked = false;
  updateCount();
}
api.on("queue:paused", showPause);
$("pauseQueue").onclick = async () => {
  $("pauseQueue").disabled = true;
  try { await api.setPaused(!paused); }
  finally { $("pauseQueue").disabled = false; }
};
$("startAll").onclick = () => api.startAll();
$("clearList").onclick = async () => {
  const info = await api.clearInfo();
  if (!info.all) return;
  const buttons = [{ label: `Убрать все (${info.all})`, value: "all", kind: "danger" }];
  if (info.done && info.done < info.all) buttons.push({ label: `Только готовые (${info.done})`, value: "done", kind: "primary" });
  buttons.push({ label: "Отмена", value: null, kind: "ghost" });
  const mode = await askUser({
    title: "Очистить список?",
    text: (info.running ? "Видео, которые переводятся прямо сейчас, останутся. " : "")
      + "Файлы на компьютере не удаляются. Копии этих видео на Диске и полученные переводы удалятся — "
      + "«Пересобрать видео» для них будет недоступно.",
    buttons,
  });
  if (!mode) return;
  const removed = await api.clearJobs(mode);
  if (removed.length) showDuplicates([]);
  for (const id of removed) {
    const card = cards.get(id);
    if (card) dropCard(card);
  }
};
$("cancelAll").onclick = async () => {
  const list = [...cards.values()];
  const runningNow = list.filter((c) => c.state === "running").length;
  const waiting = list.filter((c) => c.state === "queued").length;
  const ok = await askUser({
    title: "Отменить все переводы?",
    text: [runningNow ? `Переводятся сейчас: ${runningNow}.` : "", waiting ? `В очереди: ${waiting}.` : "",
      "Видео останутся в списке — их можно будет запустить снова. Уже сохранённые файлы не пострадают."]
      .filter(Boolean).join(" "),
    buttons: [{ label: "Отменить все", value: true, kind: "danger" }, { label: "Не отменять", value: null, kind: "ghost" }],
  });
  if (ok) {
    $("shutdownAfter").checked = false;
    api.cancelAll();
  }
};
// выключить компьютер после очереди: галочка — только на этот запуск (main её не сохраняет)
$("shutdownAfter").onchange = () => api.setShutdownAfter($("shutdownAfter").checked);
// очередь закончилась: отсчёт ведёт main (таймеры свёрнутого окна замедляются), здесь — показ и отмена
let dismissShutdown = null;
api.on("app:shutdown", async ({ seconds, keepQueue, cancelled }) => {
  if (cancelled) return dismissShutdown?.();
  $("shutdownAfter").checked = false;
  let left = seconds;
  const text = () => `Очередь закончилась. Компьютер выключится через ${left} с. `
    + (keepQueue ? "Список видео сохранится до следующего запуска." : "Копии видео с Диска программа перед этим уберёт сама.");
  const tick = setInterval(() => {
    left = Math.max(0, left - 1);
    $("askText").textContent = text();
  }, 1000);
  // любой ответ (кнопка, Esc, клик мимо) — не выключать: случайно выключить хуже, чем случайно не выключить
  const answer = askUser({ title: "Выключение компьютера", text: text(), buttons: [{ label: "Не выключать", value: true, kind: "primary" }] });
  let cancelledByMain = false;
  dismissShutdown = () => {
    cancelledByMain = true;
    dismissQuestion?.();
  };
  await answer;
  dismissShutdown = null;
  clearInterval(tick);
  if (!cancelledByMain) api.cancelShutdown();
});

$("testNotification").onclick = async () => {
  const shown = await api.testNotification();
  if (!shown) showAddNote("Windows не показала уведомление — подробности в журнале («Папка логов»)", true);
};

/**
 * Вопрос с вариантами ответа в оформлении программы (вместо системного окна Windows).
 * buttons: [{ label, value, kind: "danger" | "primary" | "ghost" }]; Esc и клик мимо — null.
 */
let dismissQuestion = null;
function askUser({ title, text, buttons, extra = [] }) {
  dismissQuestion?.();
  const modal = $("askModal");
  $("askTitle").textContent = title;
  $("askText").textContent = text;
  const box = $("askBtns");
  box.replaceChildren();
  box.before(...extra);
  return new Promise((resolve) => {
    const finish = (value) => {
      dismissQuestion = null;
      for (const element of extra) element.remove();
      modal.hidden = true;
      document.removeEventListener("keydown", onKey);
      modal.onclick = null;
      resolve(value);
    };
    dismissQuestion = () => finish(null);
    const onKey = (e) => { if (e.key === "Escape") finish(null); };
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn ${b.kind === "ghost" ? "btn-ghost" : b.kind === "danger" ? "btn-danger" : ""}`;
      btn.textContent = b.label;
      btn.onclick = () => finish(b.value);
      box.append(btn);
    }
    modal.onclick = (e) => { if (e.target === modal) finish(null); };
    document.addEventListener("keydown", onKey);
    modal.hidden = false;
    box.lastElementChild?.focus(); // по умолчанию — безопасный вариант (последний: «Отмена»)
  });
}

/** Карточку — из списка (видео уже убрано в главном процессе). */
function dropCard(card) {
  card.stopPreview?.();
  visibleThumbs.unobserve(card.node);
  card.node.remove();
  cards.delete(card.id);
  if (duplicateIds.includes(card.id)) showDuplicates(duplicateIds);
  $("emptyHint").hidden = cards.size > 0;
  updateCount();
}

// ---------- порядок очереди: карточки перетаскиваются за ручку слева от названия ----------
let dragged = null;
function setupDrag(card) {
  const { node } = card;
  const handle = node.querySelector(".drag-handle");
  // тянется только за ручку: иначе мешало бы выделять текст и двигать ползунки
  handle.addEventListener("pointerdown", () => { node.draggable = true; });
  node.addEventListener("pointerup", () => { node.draggable = false; });
  node.addEventListener("dragstart", (e) => {
    dragged = node;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", card.id);
    requestAnimationFrame(() => node.classList.add("dragging"));
  });
  node.addEventListener("dragend", () => {
    node.draggable = false;
    node.classList.remove("dragging");
    dragged = null;
    api.reorderJobs([...$("jobs").querySelectorAll(".job")].map((el) => el.dataset.id));
  });
}
// карточка встаёт перед той, над верхней половиной которой курсор, иначе — после
$("jobs").addEventListener("dragover", (e) => {
  if (!dragged) return;
  e.preventDefault();
  const over = e.target.closest(".job");
  if (!over || over === dragged) return;
  const box = over.getBoundingClientRect();
  over[e.clientY < box.top + box.height / 2 ? "before" : "after"](dragged);
});

// ---------- настройки ----------
function renderFolder(dir) {
  $("outputDir").textContent = dir || "Рядом с исходным видео";
  $("resetFolder").hidden = !dir;
}

async function initSettings() {
  fillLangSelect($("settingsLang"));
  for (let n = 1; n <= info.maxParallelJobs; n++) {
    const opt = document.createElement("option");
    opt.value = String(n);
    opt.textContent = n === 1 ? "1 видео — по очереди" : `${n} видео`;
    $("parallelJobs").append(opt);
  }
  for (let n = 1; n <= info.maxParallelJobs; n++) {
    const opt = document.createElement("option");
    opt.value = String(n);
    opt.textContent = n === 1 ? "По одному — для слабых ПК и HDD" : `По ${n} видео сразу`;
    $("diskJobs").append(opt);
  }
  for (let v = 0; v <= 100; v += 10) {
    const opt = document.createElement("option");
    opt.value = String(v);
    opt.textContent = v === 0 ? "0% — выключить" : v === 100 ? "100% — как в оригинале" : `${v}%`;
    $("originalVolume").append(opt);
  }
  const s = await api.getSettings();
  storage = s.storage;
  for (const k of SAVE_KEYS) saveDefaults[k] = s[k];
  for (const el of document.querySelectorAll("[data-setting]")) {
    const key = el.dataset.setting;
    if (el.type === "checkbox") el.checked = Boolean(s[key]);
    else el.value = String(s[key]);
    el.addEventListener("change", () => {
      const numeric = el.type === "range" || el.dataset.type === "number";
      const value = el.type === "checkbox" ? el.checked : numeric ? Number(el.value) : el.value;
      api.setSettings({ [key]: value });
      if (key !== "parallelJobs" && key !== "diskJobs") syncDependent();
      if (SAVE_KEYS.includes(key)) {
        saveDefaults[key] = value;
        refreshSaveDefaults();
      }
    });
    if (el.type === "range") el.addEventListener("input", syncDependent);
  }
  renderFolder(s.outputDir);
  syncDependent();
}

function syncDependent() {
  const gain = document.querySelector('[data-setting="voiceGain"]').value;
  $("voiceGainVal").textContent = `${Math.round(gain * 100)}%`;
  const constant = $("mixMode").value === "constant";
  $("originalVolumeLabel").textContent = constant ? "Громкость оригинала — всё время" : "Громкость оригинала — пока звучит перевод";
  $("mixNote").textContent = (constant
    ? "Оригинал и перевод звучат на заданных уровнях всё время."
    : "В паузах перевода оригинал звучит в полную громкость.");
  const saveVideo = document.querySelector('[data-setting="saveVideo"]').checked;
  document.querySelector('[data-setting="embedSubs"]').disabled = !saveVideo;
  $("videoFormat").disabled = !saveVideo;
  $("videoFormatNote").textContent = {
    mkv: "MKV принимает любое видео, звук и субтитры.",
    mp4: "Картинка не пережимается. Звук оригинала, который MP4 не принимает (DTS, PCM и т. п.), пережмётся в AAC. "
      + "Если MP4 не примет саму картинку (редкие кодеки), сохраним в MKV и напишем почему.",
  }[$("videoFormat").value] ?? "MP4 останется MP4, AVI — AVI и т. д. Если формат не справится (например, FLV), сохраним в MKV и напишем почему. В AVI, WMV, TS, MPG, OGV субтитры не встраиваются — лягут файлом рядом.";
  $("saveNone").hidden = ["saveVideo", "saveAudio", "saveVoice", "saveSubs"]
    .some((k) => document.querySelector(`[data-setting="${k}"]`).checked);


}

$("pickFolder").onclick = async () => {
  const dir = await api.pickFolder();
  if (dir) renderFolder((await api.setSettings({ outputDir: dir })).outputDir);
};
$("resetFolder").onclick = async () => renderFolder((await api.setSettings({ outputDir: "" })).outputDir);

// шапка очереди прилипла к верху (список прокручен) — тень снизу, чтобы отделить её от карточек
new IntersectionObserver(([e]) => $("queueBar").classList.toggle("stuck", !e.isIntersecting && cards.size > 0),
  { root: document.querySelector(".work") }).observe($("queueSentinel"));

// ---------- старт ----------
const info = await api.info();
showPause(info.queuePaused);
STEPS = info.steps;
LANGS = info.languages;
prepareCardTemplate();
$("appVersion").textContent = `v${info.version}${info.portable ? " · портативная" : ""}`;
$("repoBtn").hidden = !info.repoUrl;
$("repoBtn").onclick = () => api.openRepo();
$("openLogs").onclick = () => api.openLogs();
$("dzFormats").textContent = info.videoExt.map((e) => e.toUpperCase()).join(", ");
CLOUDS = await api.clouds();
buildCloudCards();
await initSettings();
seasonalDecor($("season"));
storage = cloudInfo(storage).id; // облака из настроек больше нет — первое
accountReady = refreshAccount().catch(() => showAddNote("Не удалось проверить вход в облако", true));
// список прошлого запуска (настройка «Сохранять список видео между запусками»): карточки с шагами,
// файлами и прослушиванием; недоделанные main запускает после этого ответа
for (const job of await api.listJobs()) createCard(job);
updateCount();
await accountReady;
