import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("Lotto mobile test center is served through the authenticated Worker asset route", async () => {
  const worker = await read("../cloudflare/worker.js");
  assert.match(worker, /url\.pathname === "\/lotto-test"/);
  assert.match(worker, /"\/lotto-test\.js"/);
  assert.match(worker, /action === "clickText"/);
  assert.match(worker, /安全模式已阻止此按钮/);
  const engine = await read("../services/browser-engine/server.js");
  assert.match(engine, /controls: Array.from/);
  assert.match(engine, /action === "clickText"/);
  assert.match(engine, /安全模式已阻止此按钮/);
});

test("Lotto test center uses the same-origin authenticated cloud browser API", async () => {
  const html = await read("./lotto-test.html");
  const script = await read("./lotto-test.js");
  assert.match(html, /id="openLotto"/);
  assert.match(html, /id="runChecks"/);
  assert.match(script, /\/api\/cloud-browser\/navigate/);
  assert.match(script, /\/api\/cloud-browser\/view/);
  assert.match(script, /\/api\/cloud-browser\/action/);
  assert.match(script, /\/api\/auth\/me/);
  assert.match(script, /korea-lotto-3vx\.pages\.dev/);
  const worker = await read("../cloudflare/worker.js");
  assert.match(worker, /sessionIsOwner = sessionCheck\.ok/);
  assert.match(worker, /!sessionIsOwner && !authorized\(request, env\)/);
  assert.match(worker, /First-party mobile UI: an authenticated owner session is sufficient/);
});

test("Lotto test actions require a user confirmation before clicking a page button", async () => {
  const script = await read("./lotto-test.js");
  assert.match(script, /confirm\("确认在 Lotto 云端网页中点击/);
  assert.match(script, /action:"clickText"/);
  assert.match(script, /safeLabel/);
  assert.doesNotMatch(script, /img\.addEventListener\("click"/);
});

test("Lotto test center enables session close after startup and resets controls after closing", async () => {
  const script = await read("./lotto-test.js");
  assert.match(script, /\$\("close"\)\.disabled=false/);
  assert.match(script, /\$\("close"\)\.disabled=true/);
  assert.match(script, /latest=null;\$\("pageState"\)\.textContent="尚未打开"/);
});
