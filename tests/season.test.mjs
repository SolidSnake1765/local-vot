import { test } from "node:test";
import assert from "node:assert/strict";
import { winterEnabled } from "../src/renderer/season.js";

test("Зима с 1 декабря по 30 января по местному времени, ручное включение и отключение", () => {
  for (const [month, day, active] of [[11, 30, false], [12, 1, true], [12, 31, true],
    [1, 1, true], [1, 30, true], [1, 31, false], [2, 1, false]]) {
    const date = new Date(2027, month - 1, day, 23, 59);
    assert.equal(winterEnabled("auto", date), active);
    assert.equal(winterEnabled("off", date), false);
    assert.equal(winterEnabled("winter", date), true);
  }
});
