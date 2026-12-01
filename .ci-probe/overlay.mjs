import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const name = process.argv[2];
const at = "d648f6d";
const take = (path, to = path) =>
  writeFileSync(to, execFileSync("git", ["show", `${at}:${path}`], { maxBuffer: 1 << 26 }));
const edit = (path, from, to) => {
  const text = readFileSync(path, "utf8");
  const count = text.split(from).length - 1;
  if (!count) throw new Error(`${path} 找不到：${from}`);
  writeFileSync(path, text.split(from).join(to));
  console.log(`${path}：已取代 ${count} 處`);
};
if (name === "red6") edit("tests/review-fixture.ts", '    evidenceBasis: "none",', '    evidenceBasis: "none",\n    evidenceRequest: "none",');
if (name === "main" || name === "bca") {
  take("tests/review-run.ts");
  take("tests/review-interruption.test.ts");
  if (name === "main") take("tests/review-fixture.ts");
  // 時間案例：拿掉 main 沒有的觀測欄位與命令依據，其餘斷言不變。
  take("tests/baseline-repair.test.ts", "tests/zz-timing.test.ts");
  const path = "tests/zz-timing.test.ts";
  edit(path, '    expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",baselineExitCode:null,conclusion:null});\n', "");
  edit(path, '  expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",conclusion:null});\n  expect(run.counts()).toMatchObject({published:0', '  expect(run.counts()).toMatchObject({published:0');
  edit(path, '  expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",conclusion:null});\n});', "});");
  if (name === "bca") edit(path, '{evidenceBasis:"none", notes:[], ...decision}', '{evidenceBasis:"none", evidenceRequest:"none", notes:[], ...decision}');
  writeFileSync(path, readFileSync(path, "utf8").split("\n").map((line) =>
    /^it(\.each)?\(/.test(line) && !/快取命中時基底命令|快取命中，修改|修改後剩半秒/.test(line)
      ? line.replace(/^it(\.each)?\(/, (all) => all.replace("it", "it.skip")) : line).join("\n"));
}
if (name === "bca") copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "zz-bca.txt"), "tests/zz-bca.test.ts");
