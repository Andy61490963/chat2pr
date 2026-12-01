// node relink.mjs <ref|HEAD>：測試檔固定用這個分支的版本，只替換 server 與 shared
import fs from "node:fs"; import { execSync } from "node:child_process"; import * as g from "./g.mjs";
const ref = process.argv[2], P = "tests/zz-rv4.test.ts";
g.mustBeClean("before");
let body = fs.readFileSync(".ci-probe/relink_body.txt", "utf8").replaceAll("\r\n", "\n");
// main 沒有許可欄位；只在測試資料庫補上讓同一組資料能建立，main 的程式不會讀它
if (process.argv[3] === "add-column") body = body.replace('describe("RV5", () => {', 'describe("RV5", () => {\n  beforeEach(async () => { await db.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS auto_continue_version integer"); });');
try {
  fs.writeFileSync(P, fs.readFileSync("tests/unsent-images.test.ts", "utf8").replaceAll("\r\n", "\n") + body);
  if (ref !== "HEAD") execSync(`git restore --source=${ref} --worktree -- server shared`);
  const o = g.vitest([P, "-t", "RV5", "--disable-console-intercept"]);
  for (const l of o.split("\n")) if (/^@@|Tests  | FAIL |^AssertionError|^Error:|^error:|Test Files/.test(l)) console.log(l.slice(0, 1300));
} finally { execSync("git restore --worktree -- server shared"); fs.rmSync(P, { force: true }); }
g.mustBeClean("after"); console.log("clean after; DONE " + ref);
