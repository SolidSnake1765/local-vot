<p align="center">
  <img src="assets/icon.svg" width="96" alt="">
</p>

<h1 align="center">Local VOT</h1>

<p align="center">
  <a href="README.en.md"><img src="docs/badge-en.svg" alt="lang: English"></a>
  <a href="README.md"><img src="docs/badge-ru.svg" alt="язык: Русский"></a>
</p>

<p align="center">
  Russian voice-over for your own video files, made by Yandex's video translation — like in Yandex Browser,
  but for videos on your computer.
</p>

<p align="center">
  <a href="https://github.com/SolidSnake1765/local-vot/releases/latest"><b>⬇ Download for Windows</b></a>
</p>

<p align="center">
  <img src="docs/screenshot-main.png" alt="Local VOT window: video queue and settings">
</p>

## What it is

**Local VOT** translates videos stored on your computer. The voice-over and interface are in Russian.

It is built on two open-source libraries: [vot.js](https://github.com/FOSWLY/vot.js) talks to the Yandex
translator, [ffmpeg](https://ffmpeg.org) handles audio and video. The idea is to get translations through
**your own Yandex Disk or Google Drive**: the app uploads the video's audio there, shares it for the time of
translation and passes the link to the translator. No local servers, tunnels, network setup or other complicated schemes —
add a video, press "Start", get the translated video.

> [!IMPORTANT]
> You need a **Yandex account with Yandex Disk or a Google account with Google Drive** (the free space is enough).
> You sign in on the Yandex or Google website — the app never sees your password. It only has access to its own
> files and cannot see your other files. With Google Drive a Yandex account is optional: without it translation
> uses regular voices; for lively voices, sign in to Yandex once as well.

> [!TIP]
> For large folders, choose **Google Drive** and sign in to **Yandex** for lively voices.
> Both sign-ins are in the «Облако» (Cloud) window. Google Drive uploads do not count toward your Yandex Disk limit.

> [!TIP]
> Want translation right in the browser — for YouTube and other sites? Use the
> [voice-over-translation](https://github.com/ilyhalight/voice-over-translation) extension.
> Local VOT is for videos that are already on your computer.

## Features

- **Voice-over** — the original sound is lowered while the translation speaks and plays at full volume in pauses.
- **Lively voices** aim to preserve the speakers' intonation. Select a language or use auto-detection.
  Each video card shows which voices Yandex returned.
- **Source language.** Choose auto-detection or one of nine options — English, German, French, Spanish, Italian, Japanese, Chinese, Korean and Arabic. Availability depends on Yandex.
- **Queue** — add whole folders, reorder by drag-and-drop, press "Start all". A compact drop area and folder picker stay visible as you scroll.
  Video thumbnails like in Windows Explorer and a "Show in folder" button; progress counter and overall bar (stays
  visible while you scroll the list), "Cancel all", "Clear".
  **Keep the queue between launches** to resume unfinished work automatically. Paused queues wait for you to resume.
  You can also **shut down the PC when the queue is done**.
  When a file is already listed, use "Show" to jump to it or "Next" to step through multiple matches.
  Cards show source and output sizes. The header shows the combined size of all source files
  and the size of those still waiting or in progress.
- **Retranslation.** Local VOT checks embedded audio and matching sidecars such as `Film [RU].m4a`
  or `Film.rus.m4a`. The import dialog lists matching audio files and shows which file will be replaced.
  If several audio files match, pick one by name during import or on the card. Only the selected
  file will be replaced. Bulk replacement skips these videos until you select a file.
  Choose the source track and replace the old translation, save separately or skip.
  Apply an action to a whole folder or review individual videos. Reviewed items wait for a manual start.
  Each card shows the full source path. While a video is waiting or queued, you can change its
  action on the card. Skipped videos stay on the list and are excluded from Start all.
  Choose another action to include a video again.
  MP4, MKV, MOV and M4V files with one video stream support replacing a separate embedded dub.
  A single mixed track cannot be separated into the original and the dub.
  The old version moves to the Recycle Bin only after validation. If safe replacement is unavailable,
  both versions stay on disk.
- **Pause the queue.** Active videos finish while the rest wait for you to resume.
  Pausing turns off automatic shutdown. If you keep the queue between launches, it stays paused.
- **1 to 15 simultaneous translations.** Change the limit without interrupting active jobs.
  Yandex may queue new requests. A separate setting allows up to 15 copies and 15 assemblies at once.
  For slower computers and hard drives, choose one at a time.
- **Progress.** Downloads show the amount received, speed and percentage when the size is known.
  Saving shows an estimate for the current phase after a few speed measurements.
  If audio processing fails, the app can retry once with a lower load.
  After a save error, use "Retry saving" to reuse the downloaded translation without contacting Yandex again.
- **Seasonal themes.** Cherry blossoms in spring, fireflies in summer and falling leaves in autumn.
  Pumpkins and bats appear October 25–31. Winter brings snow and frost patterns.
  From December 15 through January 15, the New Year theme replaces the frost patterns with festive lights.
  Pick any theme year-round or turn decorations off in settings.
- **Windows notifications** — when a video or the whole queue is done (if the window is minimized); can be turned off.
- **16 formats**: MP4, MKV, MOV, AVI, WebM, M4V, WMV, FLV, TS, MPG, MPEG, M2TS, MTS, 3GP, VOB, OGV.
  The result is saved in the same format as the source, or always MP4 / always MKV — your choice; the picture is never re-encoded.
- **Video quality.** The picture is copied without re-encoding. Audio is mixed and encoded separately.
- **Per-video sound settings** — original and translation volume with a preview right in the app;
  adjust it and save again, without translating again. The translation volume adapts to the original
  where the speech is, and loud videos don't distort.
- **What to save** — the translated video (with embedded subtitles), a separate `.m4a` audio track
  (for players with external tracks), the translation voice `.mp3`, subtitles `.srt`. Defaults are set in the
  settings and can be changed for any single video in its card.
- **Yandex Disk or Google Drive** — choose which one passes the video to the translator with the **«Облако»** (Cloud) button at the top of the window —
  it also describes both options and lets you sign in and out. Google Drive has no monthly upload limit like Yandex Disk.
- **Privacy.** The cloud copy contains a black frame and the selected audio. Local VOT closes the public link after translation. Keeping the queue between launches also keeps private copies for the saved jobs. See the [privacy policy](PRIVACY.md).

## Screenshots

### Select a translation to replace

Choose the original audio and the file or embedded track to update. With multiple matching audio files, selecting a name switches that video to replacement mode.

![Source track, sidecar picker and replacement summary](docs/screenshot-import.png)

### Manage a long queue

Drop more files into the compact area, pause the queue or change the action for one video. The settings panel controls translation and assembly separately.

![Paused queue, file paths and concurrency controls](docs/screenshot-queue.png)

### Follow a download

Watch the transfer speed and downloaded size. The progress bar shows a percentage when the total size is known. The spring theme is shown here.

![Download progress and spring decorations](docs/screenshot-download.png)

## Installation

Download from the [latest release](https://github.com/SolidSnake1765/local-vot/releases/latest):

| File | What it is |
|---|---|
| `Local-VOT-…-setup.exe` | **Installer** — shortcuts on the desktop and in Start, uninstalls via Settings → Apps together with all its data. |
| `Local-VOT-…-portable.zip` | **Portable** — unpack anywhere (even to a USB stick) and run `Local VOT.exe`. All settings and temporary files stay in its own `data` folder; nothing is left in the system. |

**Requirements:** Windows 10 or 11 (64-bit; works on Windows ARM through built-in emulation), internet,
a Yandex or Google account. A little Disk space is needed — up to ~1 MB per minute of video while the video is in the list
(if it runs out, the app removes the Disk copies of already finished videos).

> [!NOTE]
> The app is not signed with a paid certificate, so on first launch Windows may show
> "Windows protected your PC". Click **More info → Run anyway**.

## Updating

New versions appear on the [releases](https://github.com/SolidSnake1765/local-vot/releases) page.
To get notified: the **Watch** button at the top of the repository page → **Custom** → **Releases**.
Settings, the Yandex sign-in and the log are kept when updating.

- **Installer** — close the app, download the new `…-setup.exe` and run it: it installs over the old
  version, into the same folder.
- **Portable** — close the app and unpack the new archive **into the same place where the "Local VOT"
  folder is** (not inside it), replacing the files. The `data` folder with your settings is not replaced —
  it is not in the archive.

## How to use

1. Press the **«Облако»** (Cloud) button at the top and choose how to pass videos to the translator: Yandex Disk or
   Google Drive. Press **«Войти через Яндекс»** (Sign in with Yandex — open the Yandex page, enter the code from the
   app and allow access) or **«Войти через Google»** (Sign in with Google — the Google page opens in your browser).
   With Google Drive, also sign in to Yandex there for lively voices.

   <p align="center">
     <img src="docs/screenshot-cloud.png" alt="The Cloud window: Yandex Disk or Google Drive, sign in and out">
   </p>

2. Drag videos or a folder into the window. If Local VOT finds translations or multiple audio tracks, review the choices before adding the files.
3. In the video card, check the **original language** (the language spoken in the video), the voices and what
   to save, reorder the queue and press **«Запустить все»** (Start all). Defaults live in the right-hand
   «Настройки по умолчанию» (Default settings) panel — including how many videos to translate at once («Очередь»).
4. When the translation is ready, listen to a fragment right in the video card and adjust the volume if you
   like — **«Сохранить с этим звуком»** (Save with this sound) rebuilds the file without requesting a new translation.

<p align="center">
  <img src="docs/screenshot-sound.png" alt="Finished video: files, preview and sound settings">
</p>

New files use a `[RU]` label and go next to the source or into your selected folder. Replacement uses the location of the chosen file. If the audio format changes, the new track is saved as a separate `.m4a` file and the previous file is moved to the Recycle Bin after validation.

## FAQ and limitations

- **The Yandex translator API is unofficial.** If Yandex changes something, translation may stop working
  until the app is updated.
- **Videos up to 4 hours** — a limit of the Yandex translator. Longer videos are marked with an error right away
  (nothing is uploaded); you can cut them into parts.
- **Cloud limits.** A two-hour copy is about 85 MB. [Yandex Disk upload limits](https://www.yandex.ru/support/yandex-360/customers/disk/web/ru/manage-the-place/limits) depend on your plan and other uploads. You can also use Google Drive.
- **Lively voices** require a Yandex sign-in. Local VOT can request them for any selected language or auto-detection. [Yandex](https://browser.yandex.ru/c/watch-video) determines availability for each video. The app can fall back to regular voices.
- **To revoke the app's access** to your account, use [Yandex ID](https://id.yandex.ru) or your
  [Google account](https://myaccount.google.com/permissions) — in the list of apps you have allowed access.
  «Выйти» (Sign out) in the app revokes Google access by itself.
- **Found a bug?** Open an [issue](https://github.com/SolidSnake1765/local-vot/issues) and attach the log:
  the **«Папка логов»** (Logs folder) link at the bottom of the settings panel. The log contains no video names,
  paths or sign-in data — videos are referred to as "video #N".

## Building from source

You need [Node.js](https://nodejs.org) 24 and the keys of your own apps from [oauth.yandex.ru](https://oauth.yandex.ru)
(permissions: access to the app folder on Disk and to Disk information) and from
[console.cloud.google.com](https://console.cloud.google.com) (Google Drive API, "Desktop app" client, `drive.file` scope).

```bash
npm install
copy .env.example .env      # fill in the Yandex and Google keys
npm start                   # run from source
npm test                    # checks (tests/): ~30 s, no Yandex account or keys needed
npm run dist                # installer and portable version in the dist folder
```

## Built with

- [vot.js](https://github.com/FOSWLY/vot.js) — Yandex translator client (MIT).
- [ffmpeg](https://ffmpeg.org) 9.0.2 — audio and video. A slim custom build with only what the app needs; see
  [`scripts/build-ffmpeg.sh`](scripts/build-ffmpeg.sh). ffmpeg is distributed under the GPL v3; its license text and
  where the sources come from are in the app folder `resources\ffmpeg`.
- [Electron](https://www.electronjs.org) — app shell.

## License

[MIT](LICENSE) — use, modify and share freely, including in your own projects. The license requires one
thing: keep the author notice (© 2026 SolidSnake) and the license text.

If you fork this project or use its code and ideas, please link back to this repository:
**[github.com/SolidSnake1765/local-vot](https://github.com/SolidSnake1765/local-vot)**.

## 💜 Acknowledgements

- **The developers of [Yandex.Translate](https://translate.yandex.ru) and [Yandex.Browser](https://browser.yandex.ru)** —
  for the video voice-over translation that powers this whole app.
- **The authors of the [voice-over-translation](https://github.com/ilyhalight/voice-over-translation) extension** —
  for the idea: this app would not exist without their extension. Special thanks for the
  [vot.js](https://github.com/FOSWLY/vot.js) library that Local VOT uses to talk to the translator.

> All rights to the original software belong to their respective owners. The app is not affiliated with the
> original rights holders.

---

## My other projects

- **[Nilesoft Shell Preset](https://github.com/SolidSnake1765/nilesoft-shell-preset)**: FFmpeg in the Windows right-click
  menu: convert, compress, trim video, audio and images (GPU: NVIDIA, AMD, Intel). A Nilesoft Shell preset, English + Russian.
- **[RTSS Overlay Preset](https://github.com/SolidSnake1765/rtss-overlay-preset)**: an i2HARD-style monitoring overlay for
  RivaTuner Statistics Server: CPU, memory with live timings, GPU, FPS and frametime. No HWiNFO needed; installs with one
  file and adapts to your hardware.
- **Snake VPN**: my personal VPN service for users in Russia:
  - [Telegram bot](https://t.me/SnakeVPNServiceBot).
  - [snakeservice.tech](https://snakeservice.tech): the service website. Use it instead of the bot or together with it:
    subscription, devices, payment, support. You can sign up with Google or Discord, Telegram is not required.
  - [free.snakeservice.tech](https://free.snakeservice.tech): free proxies for Telegram. No subscription needed, so save
    the link and share it with friends: it helps when Telegram does not open.
