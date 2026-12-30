import { test } from "node:test";
import assert from "node:assert/strict";
import { seasonFor } from "../src/renderer/season.js";

test("Снег и иней всю зиму, новогодняя тема с 15 декабря по 15 января включительно", () => {
  for (const [year, month, day, expected] of [
    [2027, 12, 1, "frost"], [2027, 12, 14, "frost"], [2027, 12, 15, "winter"], [2027, 12, 31, "winter"],
    [2028, 1, 1, "winter"], [2028, 1, 15, "winter"], [2028, 1, 16, "frost"], [2028, 1, 31, "frost"],
    [2028, 2, 1, "frost"], [2028, 2, 29, "frost"], [2028, 3, 1, "spring"],
  ]) {
    for (const time of [[0, 0], [23, 59]]) {
      const date = new Date(year, month - 1, day, ...time);
      assert.equal(seasonFor("auto", date), expected, date.toString());
    }
  }
});

test("Сезоны, праздничная неделя и ручной выбор независимо от календаря", () => {
  for (const [month, day, expected] of [[1, 15, "winter"], [2, 28, "frost"], [3, 1, "spring"], [5, 31, "spring"],
    [6, 1, "summer"], [8, 31, "summer"], [9, 1, "autumn"], [10, 24, "autumn"], [10, 25, "halloween"],
    [10, 31, "halloween"], [11, 1, "autumn"], [11, 30, "autumn"], [12, 1, "frost"]]) {
    const date = new Date(2028, month - 1, day);
    assert.equal(seasonFor("auto", date), expected);
    for (const mode of ["spring", "summer", "autumn", "halloween", "winter", "frost", "off"]) {
      assert.equal(seasonFor(mode, date), mode);
    }
    assert.equal(seasonFor("other", date), "off");
  }
});
