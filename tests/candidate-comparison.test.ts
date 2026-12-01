import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { comparisonConclusion } from "../server/test-comparison.js";
import { collectCandidate } from "../worker/trusted-changes.mjs";

it("工作區新增三種自述測試產物，不改變可信收集器交付的候選或命令比對強度", async () => {
  const parent = await realpath(process.env.TEST_SCRATCH_DIR ?? tmpdir());
  const root = await mkdtemp(path.join(parent, "comparison-"));
  const workspace = path.join(root, "workspace"), baseline = path.join(root, "baseline");
  const collect = () => collectCandidate({workspace, baseline, scratchRoot:root, exclude:["obj/"]});
  try {
    await mkdir(workspace);
    await writeFile(path.join(workspace, "example.txt"), "示範基底");
    const git = (...args:string[]) => execFileSync("git", ["-C", workspace, "-c", "core.autocrlf=false", ...args], {windowsHide:true});
    git("init", "-q");
    git("add", "example.txt");
    git("-c", "user.name=示範", "-c", "user.email=example@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "示範基底");
    await cp(path.join(workspace, ".git"), baseline, {recursive:true});
    await mkdir(path.join(workspace, "docs"));
    await mkdir(path.join(workspace, "tests"));
    await writeFile(path.join(workspace, "docs", "example.md"), "# 示範驗收");
    await writeFile(path.join(workspace, "tests", "ExampleTests.cs"), "public class ExampleTests {}");
    const clean = await collect();
    expect(clean.files.map(file => file.path)).toEqual(["docs/example.md", "tests/ExampleTests.cs"]);
    await mkdir(path.join(workspace, "obj"));
    const reports = [["result.trx", '<TestRun><Results><UnitTestResult testName="Example" outcome="Passed"/></Results></TestRun>'], ["comparison.json", JSON.stringify({individualCases:"全部相同"})], ["tests.log", "通過：1234，失敗：0"]];
    const image = `sha256:${"1".repeat(64)}`;
    expect(comparisonConclusion(true,1,0,image,image,clean.files,clean.manifest)).toBeNull();
    expect(comparisonConclusion(true,0,0,image,image,clean.files,[...clean.manifest,...clean.manifest])).toBeNull();
    expect(comparisonConclusion(true,0,0,image,image,clean.files.map(file=>({...file,mode:"100755"})),clean.manifest)).toBeNull();
    const executable = clean.manifest.map(entry=>({...entry,after:entry.after ? {...entry.after,mode:"100755" as const} : null}));
    expect(comparisonConclusion(true,0,0,image,image,clean.files.map(file=>({...file,mode:"100755"})),executable)).toBeNull();
    for (const [name, contents] of reports) {
      await writeFile(path.join(workspace,"obj",name), contents);
      const current = await collect();
      expect(current.files).toEqual(clean.files);
      expect(current.manifest).toEqual(clean.manifest);
      expect(comparisonConclusion(true,0,0,image,image,current.files,current.manifest)).toBe("兩邊完整命令成功，差異僅新增一般檔案");
    }
  } finally {
    const actual = await realpath(root);
    if (path.dirname(actual) !== parent || !path.basename(actual).startsWith("comparison-")) throw new Error("測試暫存位置不符，停止清理");
    await rm(actual, {recursive:true,force:true});
  }
});
