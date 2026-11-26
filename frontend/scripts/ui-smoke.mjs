#!/usr/bin/env node
/**
 * UI smoke driver for U8: launches headless Edge over CDP, loads the dev
 * server's ?mock=1 page, drives the dual-pane browser, and asserts against
 * the DOM (not just screenshots). Screenshots land in e2e/evidence/ui-smoke/.
 *
 * Usage: node ui/scripts/ui-smoke.mjs [--url http://127.0.0.1:5199/]
 * Exit 0 = every assertion held; exit 1 = at least one failed.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EVIDENCE = path.join(REPO_ROOT, "e2e", "evidence", "ui-smoke");
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PROFILE = path.join(REPO_ROOT, "ui", "dist", ".smoke-profile");

const args = process.argv.slice(2);
const urlArg = args.indexOf("--url");
const BASE = urlArg >= 0 ? args[urlArg + 1] : "http://localhost:5199/";

let failures = 0;
function check(label, ok, detail = "") {
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark}  ${label}${detail && !ok ? ` :: ${detail}` : ""}`);
  if (!ok) failures += 1;
}

function shotName(name) {
  return path.join(EVIDENCE, name);
}

// ---- CDP plumbing ----

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        this.consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? "exception");
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.consoleErrors.push(msg.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

function launchEdge() {
  const child = spawn(EDGE, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${PROFILE}`,
    "--window-size=1440,1000",
    "--no-first-run",
    "--disable-gpu",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Edge did not print a DevTools ws URL in 15s")), 15_000);
    child.stderr.on("data", (chunk) => {
      const match = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, wsUrl: match[1] });
      }
    });
    child.on("exit", () => {
      clearTimeout(timer);
      reject(new Error("Edge exited before DevTools was ready"));
    });
  });
}

async function connect(wsUrl) {
  // The stderr ws URL targets the browser; Page.* needs a page-level target.
  const httpPort = new URL(wsUrl.replace("ws://", "http://")).port;
  const deadline = Date.now() + 10_000;
  let page;
  while (Date.now() < deadline) {
    const targets = await (await fetch(`http://127.0.0.1:${httpPort}/json/list`)).json();
    page = targets.find((target) => target.type === "page");
    if (page?.webSocketDebuggerUrl) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!page?.webSocketDebuggerUrl) throw new Error("No page target exposed over CDP");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("CDP websocket failed")));
  });
  return new Cdp(ws);
}

// ---- page helpers ----

async function navigate(cdp, url) {
  const loaded = new Promise((resolve) => {
    const listener = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === "Page.loadEventFired") {
        cdp.ws.removeEventListener("message", listener);
        resolve();
      }
    };
    cdp.ws.addEventListener("message", listener);
  });
  await cdp.send("Page.navigate", { url });
  await loaded;
  await cdp.send("Runtime.evaluate", { expression: "1", awaitPromise: false });
}

async function evalPage(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(`Page evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value;
}

async function screenshot(cdp, name) {
  const result = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(shotName(name), Buffer.from(result.data, "base64"));
}

/** Repeatedly evaluate until truthy or the deadline passes. */
async function waitFor(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await evalPage(cdp, expression);
    if (last && last.ok) return last;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return { ok: false, ...last };
}

const actions = {
  fill: (selector, value) => `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  pressEnter: (selector) => `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      return true;
    })()`,
};

// Connect through the M1 form; the mock succeeds instantly.
async function connectThroughForm(cdp) {
  // Text inputs in form order: display name, host, username.
  const fillByIndex = await evalPage(cdp, `
    (() => {
      const inputs = [...document.querySelectorAll("form input")].filter((el) => el.type === "text");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      const values = ["smoke", "mock-host", "e2e"];
      inputs.forEach((input, index) => {
        setter.call(input, values[index] ?? "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return inputs.length;
    })()`);
  check("form filled (name, host, username)", fillByIndex >= 3, `text inputs found: ${fillByIndex}`);
  await evalPage(cdp, `document.querySelector('form button[type="submit"]').click()`);
  const ready = await waitFor(
    cdp,
    `({ ok: !!document.querySelector('[data-testid="breadcrumbs-remote"]') })`,
    8000,
    "browser view",
  );
  check("dual-pane browser appears after connect", ready.ok);
  return ready.ok;
}

function paneEntry(side, name) {
  return `document.querySelector('[data-testid="entry-${side}-${name}"]')`;
}

// ---- scenario ----

async function main() {
  mkdirSync(EVIDENCE, { recursive: true });
  rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });

  const { child, wsUrl } = await launchEdge();
  const cdp = await connect(wsUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    // 1. Render the dual pane
    await navigate(cdp, `${BASE}?mock=1`);
    if (await connectThroughForm(cdp)) {
      const remote = await evalPage(cdp, `({
        projects: !!${paneEntry("remote", "projects")},
        readme: !!${paneEntry("remote", "readme.txt")},
        data: !!${paneEntry("remote", "data.bin")},
        lossy: !!${paneEntry("remote", "%E9%9B%A3.txt")},
        lossyFlag: ${paneEntry("remote", "%E9%9B%A3.txt")}?.dataset.lossy,
        link: !!${paneEntry("remote", "link-to-projects")},
        localDesktop: !!${paneEntry("local", "Desktop")},
        localDownloads: !!${paneEntry("local", "Downloads")},
      })`);
      check("remote pane lists seeded entries (dirs-first tree)", remote.projects && remote.readme && remote.data && remote.link, JSON.stringify(remote));
      check("escaped escape-name renders with lossy flag", remote.lossy && remote.lossyFlag === "true", JSON.stringify(remote));
      check("local pane lists mock desktop tree", remote.localDesktop && remote.localDownloads, JSON.stringify(remote));
      await screenshot(cdp, "01-dual-pane-initial.png");

      // 2. Navigate into a remote directory (double-click)
      await evalPage(cdp, `${paneEntry("remote", "projects")}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
      const nav = await waitFor(
        cdp,
        `({ ok: !!${paneEntry("remote", "main.rs")} })`,
        5000,
        "projects listing",
      );
      check("navigate: double-click opens projects/", nav.ok);
      const crumbs = await evalPage(cdp, `document.querySelector('[data-testid="breadcrumbs-remote"]').textContent`);
      check("breadcrumbs show the navigated path", /e2e/.test(crumbs) && /projects/.test(crumbs), crumbs);
      await screenshot(cdp, "02-remote-projects-navigated.png");
      await evalPage(cdp, `document.querySelector('[data-testid="breadcrumbs-remote"] button').click()`);
      await waitFor(cdp, `({ ok: !!${paneEntry("remote", "readme.txt")} })`, 5000, "back at home");

      // 3. Path input navigation (FR-2.9)
      await evalPage(cdp, actions.fill('[data-pane="remote"] input', "/tmp"));
      await evalPage(cdp, actions.pressEnter('[data-pane="remote"] input'));
      const tmp = await waitFor(
        cdp,
        `({ ok: !!document.querySelector('[data-pane="remote"] p.opacity-60'), path: document.querySelector('[data-pane="remote"] input').value })`,
        5000,
        "/tmp empty",
      );
      check("path input navigates to /tmp (empty dir message)", tmp.ok && tmp.path === "/tmp", JSON.stringify(tmp));
      await screenshot(cdp, "03-path-input-tmp.png");
      await evalPage(cdp, actions.fill('[data-pane="remote"] input', "/home/e2e"));
      await evalPage(cdp, actions.pressEnter('[data-pane="remote"] input'));
      await waitFor(cdp, `({ ok: !!${paneEntry("remote", "readme.txt")} })`, 5000, "back at home");

      // 4. Create a folder (FR-2.5)
      await evalPage(cdp, `document.querySelector('[data-testid="toolbar-new-folder"]').click()`);
      await evalPage(cdp, actions.fill('[data-pane="remote"] .editing-row input', "smoke-dir"));
      await evalPage(cdp, actions.pressEnter('[data-pane="remote"] .editing-row input'));
      const made = await waitFor(cdp, `({ ok: !!${paneEntry("remote", "smoke-dir")} })`, 5000, "smoke-dir");
      check("toolbar: new folder creates smoke-dir", made.ok);
      await screenshot(cdp, "04-new-folder-created.png");

      // 5. Rename an entry (FR-2.5)
      await evalPage(cdp, `${paneEntry("remote", "readme.txt")}.dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
      await evalPage(cdp, `document.querySelector('[data-testid="toolbar-rename"]').click()`);
      await evalPage(cdp, actions.fill('[data-pane="remote"] .editing-row input', "readme-renamed.txt"));
      await evalPage(cdp, actions.pressEnter('[data-pane="remote"] .editing-row input'));
      const renamed = await waitFor(
        cdp,
        `({ ok: !!${paneEntry("remote", "readme-renamed.txt")}, old: !!${paneEntry("remote", "readme.txt")} })`,
        5000,
        "rename",
      );
      check("toolbar: rename readme.txt -> readme-renamed.txt", renamed.ok && !renamed.old, JSON.stringify(renamed));
      await screenshot(cdp, "05-renamed-entry.png");

      // 6. Delete an entry (FR-2.5) — delete asks for confirmation
      //    (owner decision 2026-11-26); rename does not.
      await evalPage(cdp, `${paneEntry("remote", "readme-renamed.txt")}.dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
      await evalPage(cdp, `document.querySelector('[data-testid="toolbar-delete"]').click()`);
      const dialog = await waitFor(
        cdp,
        `(() => {
          const name = document.querySelector('[data-testid="confirm-name"]')?.textContent ?? "";
          const rowStill = !!${paneEntry("remote", "readme-renamed.txt")};
          return { ok: !!document.querySelector('[data-testid="confirm-dialog"]') && name === "readme-renamed.txt" && rowStill, name, rowStill };
        })()`,
        5000,
        "confirm dialog",
      );
      check("delete opens a confirm dialog naming the entry, nothing deleted yet", dialog.ok, JSON.stringify(dialog));
      await screenshot(cdp, "06-delete-confirm-dialog.png");
      await evalPage(cdp, `document.querySelector('[data-testid="confirm-cancel"]').click()`);
      const kept = await waitFor(
        cdp,
        `({ ok: !document.querySelector('[data-testid="confirm-dialog"]') && !!${paneEntry("remote", "readme-renamed.txt")} })`,
        5000,
        "cancel keeps the entry",
      );
      check("cancel closes the dialog and keeps the entry", kept.ok);
      await evalPage(cdp, `document.querySelector('[data-testid="toolbar-delete"]').click()`);
      await evalPage(cdp, `document.querySelector('[data-testid="confirm-delete"]').click()`);
      const deleted = await waitFor(
        cdp,
        `({ ok: !document.querySelector('[data-testid="confirm-dialog"]') && !${paneEntry("remote", "readme-renamed.txt")} })`,
        5000,
        "delete",
      );
      check("confirm deletes readme-renamed.txt", deleted.ok);
      await screenshot(cdp, "06-entry-deleted.png");

      // 7. Inline-lane small upload: dropped File under the 1 MiB cap writes
      //    through sftp/write and creates NO queue row.
      const inlineDrop = await evalPage(cdp, `
        (async () => {
          const bytes = new Uint8Array(2048).fill(0x7e);
          const file = new File([bytes], "tiny.txt", { type: "text/plain" });
          const dt = new DataTransfer();
          dt.items.add(file);
          const pane = document.querySelector('[data-pane="remote"]');
          pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            if (document.querySelector('[data-testid="entry-remote-tiny.txt"]')) break;
            await new Promise((resolve) => setTimeout(resolve, 60));
          }
          return {
            listed: !!document.querySelector('[data-testid="entry-remote-tiny.txt"]'),
            queueRows: document.querySelectorAll('[data-testid="queue-row"]').length,
          };
        })()`);
      check("inline lane: 2 KiB drop writes via sftp/write (no queue row)", inlineDrop.listed && inlineDrop.queueRows === 0, JSON.stringify(inlineDrop));
      await screenshot(cdp, "07-inline-small-upload.png");

      // 8. Large upload through the queue (drop a 4 MiB File onto the remote pane)
      await evalPage(cdp, `
        (() => {
          const bytes = new Uint8Array(4 * 1024 * 1024).fill(0xa5);
          const file = new File([bytes], "big.bin", { type: "application/octet-stream" });
          const dt = new DataTransfer();
          dt.items.add(file);
          const pane = document.querySelector('[data-pane="remote"]');
          pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
          return true;
        })()`);
      const progress = await waitFor(
        cdp,
        `(() => {
          const row = document.querySelector('[data-testid="queue-row"][data-name="big.bin"]');
          if (!row) return { ok: false, note: "no row yet" };
          const status = row.getAttribute("data-status");
          const percent = row.querySelector('[data-testid="queue-percent"]')?.textContent ?? "";
          const phase = row.children[2]?.textContent ?? "";
          return { ok: status === "completed", status, percent, phase, listed: !!document.querySelector('[data-testid="entry-remote-big.bin"]') };
        })()`,
        15000,
        "big.bin upload",
      );
      check("queue: big.bin reaches completed", progress.ok, JSON.stringify(progress));
      check("queue: progress shows 100%", progress.percent === "100%", JSON.stringify(progress));
      check("remote listing shows uploaded big.bin", progress.listed === true, JSON.stringify(progress));
      await screenshot(cdp, "08-queue-upload-completed.png");

      // 9. Download it back through the queue (context menu FR-2.3)
      await evalPage(cdp, `${paneEntry("remote", "big.bin")}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))`);
      const menuUp = await waitFor(cdp, `({ ok: !!document.querySelector('[role="menu"]') })`, 3000, "context menu");
      check("context menu opens on entry", menuUp.ok);
      await screenshot(cdp, "09-context-menu-open.png");
      const menuButtons = await evalPage(cdp, `[...document.querySelectorAll('[role="menu"] button')].map((b) => b.textContent.trim())`);
      const downloadButton = menuButtons.findIndex((label) => /unduh|download/i.test(label));
      check("context menu offers download (FR-2.3)", downloadButton >= 0, menuButtons.join(", "));
      await evalPage(cdp, `document.querySelectorAll('[role="menu"] button')[${downloadButton}].click()`);
      const downloaded = await waitFor(
        cdp,
        `(() => {
          const notice = document.querySelector('[data-testid="notice"]')?.textContent ?? "";
          const row = document.querySelector('[data-testid="queue-row"][data-name="big.bin"]');
          return {
            ok: /Downloaded big\\.bin/.test(notice) && !!document.querySelector('[data-testid="entry-local-big.bin"]'),
            notice,
            status: row?.getAttribute("data-status"),
          };
        })()`,
        15000,
        "download",
      );
      check("download: queue row completed and file lands in local pane", downloaded.ok, JSON.stringify(downloaded));
      await screenshot(cdp, "10-download-completed.png");

      // 10. Cancel a large in-flight upload (slow push lane via ?pushdelay)
      await navigate(cdp, `${BASE}?mock=1&pushdelay=250`);
      if (await connectThroughForm(cdp)) {
        await evalPage(cdp, `
          (() => {
            const bytes = new Uint8Array(16 * 1024 * 1024).fill(0x5a);
            const file = new File([bytes], "cancelme.bin", { type: "application/octet-stream" });
            const dt = new DataTransfer();
            dt.items.add(file);
            document.querySelector('[data-pane="remote"]').dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
            return true;
          })()`);
        const running = await waitFor(
          cdp,
          `(() => {
            const row = document.querySelector('[data-testid="queue-row"][data-name="cancelme.bin"]');
            const status = row?.getAttribute("data-status");
            const percent = row?.querySelector('[data-testid="queue-percent"]')?.textContent ?? "";
            return { ok: status === "running" && percent !== "0%" && percent !== "", status, percent };
          })()`,
          10000,
          "cancelme pushing",
        );
        check("queue: cancelme.bin goes queued -> running with push progress", running.ok, JSON.stringify(running));
        await screenshot(cdp, "11-cancel-inflight-upload.png");
        await evalPage(cdp, `
          (() => {
            const row = document.querySelector('[data-testid="queue-row"][data-name="cancelme.bin"]');
            row?.querySelector('[data-testid="queue-cancel"]')?.click();
            return !!row;
          })()`);
        const cancelled = await waitFor(
          cdp,
          `(() => {
            const row = document.querySelector('[data-testid="queue-row"][data-name="cancelme.bin"]');
            const status = row?.getAttribute("data-status");
            const percent = row?.querySelector('[data-testid="queue-percent"]')?.textContent ?? "";
            return { ok: status === "cancelled", status, percent };
          })()`,
          8000,
          "cancelme cancelled",
        );
        check("queue: cancel button settles the row to cancelled", cancelled.ok, JSON.stringify(cancelled));
        check("cancelled row is below 100%", cancelled.percent !== "100%", JSON.stringify(cancelled));
        // The pane lists on its own mutations; a post-cancel refresh is the
        // user flow (same re-list the S8 driver does) before asserting the
        // staging file is gone.
        await evalPage(cdp, `document.querySelector('[data-testid="toolbar-refresh"]')?.click()`);
        const cleaned = await waitFor(
          cdp,
          `(() => {
            const target = document.querySelector('[data-testid="entry-remote-cancelme.bin"]');
            const leftovers = [...document.querySelectorAll('[data-testid^="entry-remote-"]')]
              .map((el) => el.getAttribute("data-testid"))
              .filter((name) => name.includes(".dbx-upload-"));
            return { ok: !target && leftovers.length === 0, targetPresent: !!target, leftovers };
          })()`,
          5000,
          "cancel cleanup",
        );
        check(
          "cancelled push leaves no target and no staging leftovers (S8 behavior)",
          cleaned.ok,
          JSON.stringify(cleaned),
        );
        await screenshot(cdp, "12-cancelled-upload.png");
      }
    }

    const errors = cdp.consoleErrors.filter((line) => line && !/Download the React DevTools/i.test(line));
    check("no console errors during the whole run", errors.length === 0, errors.join(" | ").slice(0, 500));
  } finally {
    child.kill();
    try {
      rmSync(PROFILE, { recursive: true, force: true });
    } catch {}
  }

  console.log(failures === 0 ? "UI SMOKE: ALL PASS" : `UI SMOKE: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("smoke driver crashed:", error);
  process.exit(1);
});
