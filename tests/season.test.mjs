import { test } from "node:test";
import assert from "node:assert/strict";
import { seasonFor } from "../src/renderer/season.js";

test("Зима с 1 декабря по 30 января по местному времени, ручное включение и отключение", () => {
  for (const [month, day, active] of [[11, 30, false], [12, 1, true], [12, 31, true],
    [1, 1, true], [1, 30, true], [1, 31, false], [2, 1, false]]) {
    const date = new Date(2027, month - 1, day, 23, 59);
    assert.equal(seasonFor("auto", date) === "winter", active);
    assert.equal(seasonFor("off", date), "off");
    assert.equal(seasonFor("winter", date), "winter");
  }
});

test("Сезоны, праздничная неделя и ручной выбор независимо от календаря", () => {
  for (const [month, day, expected] of [[1, 31, "off"], [2, 29, "off"], [3, 1, "spring"], [5, 31, "spring"],
    [6, 1, "summer"], [8, 31, "summer"], [9, 1, "autumn"], [10, 24, "autumn"], [10, 25, "halloween"],
    [10, 31, "halloween"], [11, 1, "autumn"], [11, 30, "autumn"], [12, 1, "winter"]]) {
    const date = new Date(2028, month - 1, day);
    assert.equal(seasonFor("auto", date), expected);
    for (const mode of ["spring", "summer", "autumn", "halloween", "winter", "off"]) {
      assert.equal(seasonFor(mode, date), mode);
    }
    assert.equal(seasonFor("other", date), "off");
  }
});
