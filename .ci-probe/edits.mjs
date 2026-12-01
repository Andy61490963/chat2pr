// fix＝候選修法（只供比較）；C0、C1、C3＝上一批存活的改壞
import fs from "node:fs";
const N = "\n";
const SQL = '"SELECT id,repo,repo_revision FROM projects WHERE repo_id=$1 OR (repo_id IS NULL AND lower(repo)=lower($2)) ORDER BY repo_id NULLS LAST LIMIT 1"';
export const edits = {
  fix: [
    ["server/app.ts",
      "        const hit = (" + N + "          await c.query(" + N + "            " + SQL + "," + N + "            [body.repository.id, before]," + N + "          )" + N + "        ).rows[0] as CheckedRepo | undefined;" + N,
      "        const repositoryId = body.repository.id;" + N +
      "        const find = async () => (await c.query(" + SQL + ", [repositoryId, before])).rows[0] as CheckedRepo | undefined;" + N +
      "        let hit = await find();" + N +
      "        if (hit) {" + N +
      '          await c.query("LOCK TABLE group_projects IN SHARE ROW EXCLUSIVE MODE");' + N +
      "          hit = await find();" + N + "        }" + N],
    ["server/validation-queue.ts", "jsonb_build_array(enabled,validated_at,setup_status,setup_input,setup_plan)", "jsonb_build_array(enabled,validated_at,setup_input,setup_plan)"],
    ["server/validation-queue.ts", "original.repo, original.revision, original.validation]," + N + "        );", "original.repo, original.revision, original.validation]," + N + '        ).catch(() => console.warn("無法保存驗證重試用完的原因，請確認資料庫連線。"));'],
    ["server/triage.ts", "FROM projects WHERE id=ANY($1) FOR SHARE", "FROM projects WHERE id=ANY($1) ORDER BY id FOR SHARE"],
  ],
  C0: [["server/app.ts", ': "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE", [change.id]', ': "SELECT id FROM projects WHERE id=$1", [change.id]']],
  C1: [["server/validation-queue.ts", "          original: job.data.original," + N, ""]],
  C3: [["server/validation-queue.ts", "AND validation_error IS NULL AND ${validationState}=$5", "AND ${validationState}=$5"]],
};
export function apply(name, read = (f) => fs.readFileSync(f, "utf8").replace(/\r\n/g, N), write = (f, t) => fs.writeFileSync(f, t)) {
  for (const [file, from, to] of edits[name]) {
    const t = read(file);
    if (t.split(from).length !== 2 || from === to) throw Error(`修改位置不符 ${name} ${file}`);
    write(file, t.replace(from, () => to));
  }
}
