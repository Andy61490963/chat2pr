const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const root = process.cwd(), i = process.env.MUT_C;
const rule = i === undefined ? null : JSON.parse(fs.readFileSync(path.join(root, ".ci-probe/mutations-c.json"), "utf8"))[Number(i)];
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
module.exports = {
  root, resolve: { alias: { "@": path.join(root, "src") } },
  plugins: rule ? [{ name: "mutation-c", enforce: "pre", load(id) {
    if (path.resolve(id.split("?")[0]) !== path.resolve(root, rule.file)) return;
    const original = fs.readFileSync(path.resolve(root, rule.file), "utf8").replace(/\r\n/g, "\n");
    if (original.split(rule.from).length !== 2) throw Error("改壞位置不唯一 " + rule.name);
    const changed = original.replace(rule.from, () => rule.to);
    fs.writeFileSync(path.join(root, ".ci-probe/applied-c.txt"), `${rule.name} ${hash(original)} ${hash(changed)}`);
    return changed;
  } }] : [],
  test: { env: { SECRETS_FILE: "tests/fixtures/secrets.json", PUBLIC_URL: "http://localhost:4310", ADMIN_GITHUB_ID: "1000001" },
    include: ["tests/**/*.test.ts"], testTimeout: 30000, fileParallelism: false },
};
