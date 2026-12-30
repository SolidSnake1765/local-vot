// Мост между интерфейсом и главным процессом: интерфейс не имеет доступа к Node.js,
// только к этим функциям.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const EVENTS = ["jobs:scanning", "queue:paused", "cloud:code", "job:update", "app:shutdown"];

contextBridge.exposeInMainWorld("api", {
  info: () => ipcRenderer.invoke("app:info"),

  // облака (clouds.js): список, входы, вход и выход по id облака
  clouds: () => ipcRenderer.invoke("cloud:list"),
  cloudStatus: () => ipcRenderer.invoke("cloud:status"),
  cloudLogin: (id) => ipcRenderer.invoke("cloud:login", id),
  cancelCloudLogin: () => ipcRenderer.invoke("cloud:cancel"),
  cloudLogout: (id) => ipcRenderer.invoke("cloud:logout", id),
  openCodePage: () => ipcRenderer.invoke("cloud:openCodePage"),
  openRepo: () => ipcRenderer.invoke("app:openRepo"),
  openLogs: () => ipcRenderer.invoke("app:openLogs"),
  logError: (message) => ipcRenderer.invoke("log:renderer", message),

  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  pickVideos: () => ipcRenderer.invoke("dialog:pickVideos"),
  pickVideoFolder: () => ipcRenderer.invoke("dialog:pickVideoFolder"),
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),

  addJobs: (files) => ipcRenderer.invoke("jobs:add", files),
  confirmJobs: (id, choices) => ipcRenderer.invoke("jobs:confirm", id, choices),
  stopScan: () => ipcRenderer.invoke("jobs:stopScan"),
  setJobReview: (id, choice) => ipcRenderer.invoke("jobs:review", id, choice),
  listJobs: () => ipcRenderer.invoke("jobs:list"),
  cancelJob: (id) => ipcRenderer.invoke("jobs:cancel", id),
  startJob: (id) => ipcRenderer.invoke("jobs:start", id),
  setPaused: (on) => ipcRenderer.invoke("jobs:setPaused", on),
  startAll: () => ipcRenderer.invoke("jobs:startAll"),
  reorderJobs: (ids) => ipcRenderer.invoke("jobs:reorder", ids),
  setJobVoice: (id, lively) => ipcRenderer.invoke("jobs:setVoice", id, lively),
  setJobLang: (id, lang) => ipcRenderer.invoke("jobs:setLang", id, lang),
  retranslate: (id) => ipcRenderer.invoke("jobs:retranslate", id),
  remux: (id) => ipcRenderer.invoke("jobs:remux", id),
  setJobSound: (id, patch) => ipcRenderer.invoke("jobs:setSound", id, patch),
  setJobSave: (id, patch) => ipcRenderer.invoke("jobs:setSave", id, patch),
  showSource: (id) => ipcRenderer.invoke("jobs:showSource", id),
  preview: (id, start) => ipcRenderer.invoke("jobs:preview", id, start),
  removeJob: (id) => ipcRenderer.invoke("jobs:remove", id),
  clearInfo: () => ipcRenderer.invoke("jobs:clearInfo"),
  clearJobs: (mode) => ipcRenderer.invoke("jobs:clear", mode),
  cancelAll: () => ipcRenderer.invoke("jobs:cancelAll"),
  testNotification: () => ipcRenderer.invoke("app:testNotification"),
  setShutdownAfter: (on) => ipcRenderer.invoke("app:setShutdownAfter", on),
  cancelShutdown: () => ipcRenderer.invoke("app:cancelShutdown"),
  showItem: (p) => ipcRenderer.invoke("shell:showItem", p),
  jobThumb: (id) => ipcRenderer.invoke("jobs:thumb", id),
  openVideo: (id) => ipcRenderer.invoke("jobs:openVideo", id),

  // путь к файлу, брошенному в окно (с Electron 32 File.path больше нет)
  pathForFile: (file) => webUtils.getPathForFile(file),

  on(channel, callback) {
    if (!EVENTS.includes(channel)) return () => {};
    const handler = (_e, data) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
