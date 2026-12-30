import { test } from "node:test";
import assert from "node:assert/strict";
import { formatSize, queueSize } from "../src/renderer/sizes.js";

test("Размеры исходников и результатов от нуля до терабайтов", () => {
  for (const [bytes, expected] of [[0, "0 Б"], [999, "999 Б"], [1024, "1 КБ"], [1024 ** 2 - 1, "1 МБ"],
    [1.25 * 1024 ** 3, "1,25 ГБ"], [1024 ** 4, "1 ТБ"], [null, "Размер неизвестен"], [-1, "Размер неизвестен"]]) {
    assert.equal(formatSize(bytes), expected);
  }
});

test("Сводка различает исходники и оставшиеся задания, сообщает о недоступных файлах", () => {
  assert.equal(queueSize([]), "");
  const list = ["queued", "running", "idle", "done", "cancelled", "error"].map(state => ({ state, bytes: 1024 }));
  assert.match(queueSize(list), /6 КБ.*3 КБ/);
  list[0].bytes = null;
  assert.match(queueSize(list), /от 5 КБ.*от 2 КБ.*Без размера · 1/);
  assert.doesNotMatch(queueSize([list[0]]), /0 Б/);
});
