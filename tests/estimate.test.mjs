import { test } from "node:test";
import assert from "node:assert/strict";
import { phaseEstimate } from "../src/main/estimate.js";

test("Оценка не учитывает долгий старт, не откатывает полосу и исчезает при остановке", () => {
  const update = phaseEstimate();
  assert.equal(update(0, 0).eta, null);
  assert.equal(update(0.05, 7000).eta, null);
  assert.equal(update(0.1, 7500).eta, null);
  assert.equal(update(0.2, 8500).eta, 8);
  assert.equal(update(0.18, 8800).progress, 0.2);
  assert.equal(update(0.2, 12000).eta, null);
  assert.deepEqual(update(1, 12100), { progress: 0.99, eta: null });
});
