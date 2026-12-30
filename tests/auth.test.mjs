import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { requestSignal } from "../src/main/request.js";

const src = (file) => new URL(`../src/main/${file}`, import.meta.url).href;
let token;
mock.module(src("config.js"), { exports: { getCredentials: () => ({}) } });
mock.module(src("secret.js"), { exports: { tokenStore: () => ({
  load: () => token, clear: () => { token = null; }, save: (next) => { token = next; },
}) } });
const auth = await import(src("auth.js"));

test("Поздний ответ Яндекса после выхода не восстанавливает аккаунт", async (t) => {
  token = { expires_in: 1, obtained_at: 0, refresh_token: "mock" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ access_token: "fresh", expires_in: 90000 }));
  const pending = auth.getToken();
  auth.logout();
  assert.equal(await pending, null);
  assert.equal(token, null);
});

test("Параллельные задания обновляют вход один раз и сохраняют возможность следующего обновления", async (t) => {
  token = { expires_in: 1, obtained_at: 0, refresh_token: "mock" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ access_token: "fresh", expires_in: 90000 }));
  const result = await Promise.all(Array.from({ length: 15 }, () => auth.getToken()));
  assert.ok(result.every(v => v === "fresh"));
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(token.refresh_token, "mock");
});

test("Запрос прерывается по таймауту или немедленно по отмене", async () => {
  const c = new AbortController();
  const cancelled = requestSignal(c.signal);
  c.abort();
  assert.equal(cancelled.aborted, true);
  const timeout = requestSignal(new AbortController().signal, 5);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(timeout.reason?.name, "TimeoutError");
});
