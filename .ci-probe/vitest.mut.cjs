const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const root = process.cwd(), index = process.env.MUT === undefined ? null : Number(process.env.MUT);
const rule = index === null ? null : JSON.parse(fs.readFileSync(path.join(root, ".ci-probe/mutations.json"), "utf8"))[index];
const source = rule && path.resolve(root, rule[1]);
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
module.exports = {
  root, resolve: { alias: { "@": path.join(root, "src") } },
  plugins: rule ? [{ name: "mutation", enforce: "pre", load(id) {
    if (path.resolve(id.split("?")[0]) !== source) return;
    const original = fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n");
    let changed = original;
    for (const [a, b] of [rule.slice(2, 4), ...rule.slice(6)]) {
      if (changed.split(a).length !== 2) throw Error("改壞位置不唯一 " + rule[0]);
      changed = changed.replace(a, () => b);
    }
    if (changed === original) throw Error("差異未套用");
    fs.writeFileSync(path.join(root, ".ci-probe/applied.txt"), `${index} ${hash(original)} ${hash(changed)}`);
    return changed;
  } }] : [],
  test: { env: { SECRETS_FILE: "tests/fixtures/secrets.json", PUBLIC_URL: "http://localhost:4310", ADMIN_GITHUB_ID: "1000001" }, include: ["tests/**/*.test.ts"], testTimeout: 30000, fileParallelism: false },
};
