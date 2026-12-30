// Проверяем именно установленный клиент и его формат сообщений. Сеть полностью подменена.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VideoTranslationRequest, VideoTranslationResponse, YandexSessionResponse, SubtitlesResponse } from "@vot.js/shared/protos";
import { translate } from "../src/main/vot.js";

test("vot.js передаёт уникальную ссылку и живые голоса, возвращает язык и русские субтитры", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-vot-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = "https://drive.google.com/file/d/example/view?usp=sharing&lv=test";
  const encode = (type, fields) => new Response(type.encode(type.fromPartial(fields)).finish());
  let request;
  t.mock.method(globalThis, "fetch", async (uri, opts) => {
    switch (new URL(uri).pathname) {
      case "/session/create": return encode(YandexSessionResponse, { secretKey: "test", expires: 3600 });
      case "/video-translation/translate":
        request = VideoTranslationRequest.decode(new Uint8Array(await opts.body.arrayBuffer()));
        return encode(VideoTranslationResponse, { status: 1, translationId: "test", language: "ja",
          isLivelyVoice: true, url: "https://example.invalid/audio" });
      case "/audio": return new Response(Buffer.alloc(4096));
      case "/video-subtitles/get-subtitles":
        return encode(SubtitlesResponse, { subtitles: [{ language: "ru", url: "https://example.invalid/subs" }] });
      case "/subs": return Response.json({ subtitles: [{ startMs: 0, durationMs: 1000, text: "Тест" }] });
      default: throw new Error("Неизвестный запрос");
    }
  });
  const result = await translate(url, 60, path.join(dir, "test"), () => {}, AbortSignal.timeout(5000),
    { lang: "auto", lively: true, token: "test" });
  assert.deepEqual([request.url, request.language, request.responseLanguage, request.useLivelyVoice], [url, "auto", "ru", true]);
  assert.deepEqual([result.detectedLang, result.lively, result.subsCount], ["ja", true, 1]);
});
