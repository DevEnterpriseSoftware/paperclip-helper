import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "./helpers.mjs";
import { readJson, rename, writeJson } from "../src/store.mjs";

const refused = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

test("a rename Windows refuses for a moment (a scanner has the file open) is tried again until it goes through", () => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    let calls = 0;
    const waits = [];
    rename("a", "b", {
      platform: "win32",
      renameSync: () => {
        calls += 1;
        if (calls < 4) throw refused(code);
      },
      sleep: (ms) => waits.push(ms),
    });
    assert.equal(calls, 4, code);
    assert.deepEqual(waits, [10, 20, 40], "a little longer each time");
  }
});

test("a rename refused for good on Windows fails after about two seconds; elsewhere, or for another error, at once", () => {
  const waits = [];
  assert.throws(() => rename("a", "b", { platform: "win32", renameSync: () => { throw refused("EPERM"); }, sleep: (ms) => waits.push(ms) }), { code: "EPERM" });
  assert.equal(waits.length, 8);
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 2_500);

  for (const [platform, code] of [["linux", "EPERM"], ["win32", "ENOENT"]]) {
    let calls = 0;
    assert.throws(() => rename("a", "b", { platform, renameSync: () => { calls += 1; throw refused(code); }, sleep: () => {} }), { code });
    assert.equal(calls, 1, `${platform} ${code}`);
  }
});

test("writeJson replaces the file whole and leaves no temporary file behind", () => {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  writeJson(file, { a: 1 });
  writeJson(file, { a: 2 });
  assert.deepEqual(readJson(file, null), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
