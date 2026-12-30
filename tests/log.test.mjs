import { test } from "node:test";
import assert from "node:assert/strict";
import { hideVideo, scrub } from "../src/main/log.js";

test("Журнал скрывает названия, ссылки обоих облаков и ключи входа", () => {
  hideVideo("clip-sample.mp4", 1);
  const line = scrub("clip-sample.mp4 https://drive.google.com/file/d/example/view gdrive:example "
    + "https://disk.yandex.ru/i/example Bearer example.oauth OAuth example.oauth");
  assert.doesNotMatch(line, /example|sample/);
  assert.match(line, /видео #1/);
});
