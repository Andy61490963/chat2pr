#!/bin/bash
# plan.sh：先印計畫，再套用 T 改壞重跑三次，最後還原
set -e
f=tests/zz-plan.test.ts
cat tests/unsent-images.test.ts .ci-probe/probes/plan.txt > $f
node node_modules/vitest/vitest.mjs run $f -t "PROBE PLAN" 2>&1 | grep -E "^PROBE|Tests " || true
cp server/triage.ts /tmp/triage.ts
node -e 'const fs=require("fs");const t=fs.readFileSync("server/triage.ts","utf8");const a="WHERE id=ANY($1) ORDER BY id FOR SHARE";if(t.split(a).length!==2)throw 1;fs.writeFileSync("server/triage.ts",t.replace(a,"WHERE id=ANY($1) FOR SHARE"))'
for i in 1 2 3; do node node_modules/vitest/vitest.mjs run $f -t "PROBE PLAN|'T1'" 2>&1 | grep -E "^PROBE|Tests |✓|×|deadlock" | cut -c1-300 || true; done
cp /tmp/triage.ts server/triage.ts; rm -f $f
git status --porcelain --untracked-files=no; echo "## 計畫診斷結束"
