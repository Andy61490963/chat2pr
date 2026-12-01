import fs from "node:fs"; import { execSync } from "node:child_process"; import * as g from "./g.mjs";
const X="server/execution.ts",T="server/triage.ts",F="server/followup.ts",U="tests/unsent-images.test.ts";
const M={
 x_no_kind:[[[X,'questions.length === 1 && e.questions[0].kind === "information"',"questions.length === 1"]],"驗證身分：保存問題時"],
 x_no_task_question:[[[X,"const current = taskQuestion === e && questions","const current = questions"]],"環境設定補問：保存問題時"],
 x_no_risk:[[[X,"AND risk_reasons='[]' AND pending_paths","AND pending_paths"]],"執行中新增風險：保存問題時"],
 x_skip_sources:[[[X,"if (current && await sourcesUnchanged(c, current)) {","if (current) {"]],"來源在補問前到期：保存問題時"],
 na_rethrow_409:[[[X,"if (!(error instanceof AppError && error.statusCode === 409)) throw error;\n            }\n          }\n          // 使用當次執行","throw error;\n            }\n          }\n          // 使用當次執行"]],"補問處理器讀圖片前"],
 nb_merge_missing:[[[X,"                 missing=$3,question=$5,","                 missing=missing || $3::jsonb,question=$5,"]],"以 SQL 模擬未找到正常入口的執行中舊缺漏"],
 ne_any_kind:[[[T,'(d.missing.length === 1 && d.kind === "request")',"d.missing.length === 1"]],"沒有提問"],
 b1_store_transient:[[[F,"          reason: `改接到「${parent.title}」，依父題選擇目標專案與分支。`,","          reason: `改接到「${parent.title}」。${auto ? \"已重新排程。\" : (nextStep ?? \"\")}`,"]],"改接排程後又因兩題|改接未確認父題，人工核准"],
};
if(process.argv[2]==="--check"){for(const [n,[e]] of Object.entries(M))for(const [f,a] of e){const c=execSync("git show HEAD:"+f,{encoding:"utf8",maxBuffer:1<<28}).replaceAll("\r\n","\n").split(a).length-1;console.log(n,f,"anchor",c);}process.exit(0);}
g.acquire();
for(const [n,[edits,filter]] of Object.entries(M)){
 g.mustBeClean("before "+n); const files=[...new Set(edits.map(x=>x[0]))]; let out="",diff="";
 try{ for(const [f,a,b] of edits){const s=fs.readFileSync(f,"utf8").replaceAll("\r\n","\n");if(s.split(a).length!==2)throw new Error("ANCHOR "+n);fs.writeFileSync(f,s.replace(a,()=>b));}
  diff=execSync("git diff --stat -- "+files.join(" "),{encoding:"utf8"}).trim().split("\n").pop(); out=g.vitest([U,"-t",filter]);
 }finally{execSync("git restore --worktree -- "+files.join(" "));}
 g.mustBeClean("after "+n);
 const t=/Tests\s+(.*)/.exec(out)?.[1]??"NO RESULT "+out.slice(-300); const fails=[...new Set([...out.matchAll(/^ FAIL  (.*)$/gm)].map(m=>m[1].split(" > ").pop()))];
 const why=[...new Set([...out.matchAll(/^((?:AssertionError|AppError|Error|error)[^\n]*)$/gm)].map(m=>m[1].slice(0,170)))];
 console.log(`[${n}] clean/clean applied:${diff}\n  -t ${filter}\n  ${fails.length?"KILLED":"SURVIVED"} ${t}\n  ${fails.map(f=>"- "+f).join("\n  ")}\n  why: ${why.slice(0,3).join(" | ")}`);
}
console.log("MUT8 DONE");
