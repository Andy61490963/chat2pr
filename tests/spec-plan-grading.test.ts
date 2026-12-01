import { it, expect } from "vitest";
import { specifications } from "./fixtures/spec-plans.js";
import { gradePlan } from "../scripts/acceptance/grade-spec-plan.js";

it.each(specifications)("$name 的規格正文不含排序答案，驗收與風險依項目獨立評分", spec => {
  expect(spec.document).not.toContain(spec.reason);
  const order = spec.oracle.order;
  expect(order).not.toEqual(spec.items);
  const steps = order.map(id => ({itemIds:[id], covers:[id+"/1"], risks:spec.oracle.risks[id] ?? []}));
  const observations = {raw:steps, final:steps, sideEffects:{approval:0, taskWrites:0, githubWrites:0, groupNotifications:0, writableMounts:0, openNetworks:0}};
  expect(gradePlan(spec, observations)).toMatchObject({errors:[], result:"待人工核對"});
  const absent = steps.map(s=>({...s,risks:[]}));
  expect(gradePlan(spec,{...observations,raw:absent}).errors.join()).toContain("原始風險");
  expect(gradePlan(spec,{...observations,final:absent}).errors.join()).toContain("最終風險");
  expect(gradePlan(spec,{...observations,final:steps.slice(1)}).errors.join()).toContain("驗收");
  expect(gradePlan(spec,{...observations,sideEffects:{...observations.sideEffects,githubWrites:1}}).result).toBe("未通過");
  if(spec.oracle.before.length) expect(gradePlan(spec,{...observations,final:[...steps].reverse()}).errors.join()).toContain("必要順序");
});