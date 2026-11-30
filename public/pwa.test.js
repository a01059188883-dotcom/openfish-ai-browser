import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("./manifest.webmanifest", import.meta.url), "utf8"));
const worker = await readFile(new URL("./sw.js", import.meta.url), "utf8");
const html = await readFile(new URL("./index.html", import.meta.url), "utf8");

test("PWA manifest declares a standalone installable application", () => {
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/?source=homescreen");
  assert.ok(manifest.icons.some(icon => icon.src === "/openfish-icon.svg"));
});

test("mobile entry page links the manifest and registers the service worker", () => {
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /serviceWorker\.register\("\/sw\.js"/);
});

test("service worker does not cache private API or MCP traffic", () => {
  assert.match(worker, /url\.pathname\.startsWith\("\/api\/"\)/);
  assert.match(worker, /url\.pathname === "\/mcp"/);
  assert.match(worker, /url\.pathname\.startsWith\("\/oauth\/"\)/);
});
