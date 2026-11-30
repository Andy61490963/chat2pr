import { expect, it, vi } from "vitest";
import { deployRevision, revisionCheck } from "../scripts/lib/deploy-plan.mjs";

const target = "a".repeat(40);
const old = "b".repeat(40);
const health = (revision?: string) => ({ status: 200, body: JSON.stringify({ ok: true, revision }) });

it.each(["建置", "重啟"])("%s 失敗後，同一個目標版本重跑會重新建置、重啟並驗證", async (failure) => {
  let recorded: string | undefined = old;
  const actions: string[] = [];
  let interrupted = true;
  const run = () => deployRevision({
    target, recorded, force: false, current: async () => true,
    clear: () => { recorded = undefined; },
    apply: async () => {
      for (const action of ["建置", "重啟"]) {
        actions.push(action);
        if (interrupted && action === failure) throw new Error(failure);
      }
    },
    smoke: async () => { actions.push("冒煙"); },
    record: () => { recorded = target; },
  });
  await expect(run()).rejects.toThrow(failure);
  expect(recorded).not.toBe(target);
  interrupted = false;
  actions.length = 0;
  await run();
  expect(actions).toEqual(["建置", "重啟", "冒煙"]);
  expect(recorded).toBe(target);
  actions.length = 0;
  await run();
  expect(actions).toEqual(["冒煙"]);
});

it("已有成功紀錄但服務版本不同仍要部署，冒煙失敗不得留下成功紀錄", async () => {
  const clear = vi.fn(), apply = vi.fn(), record = vi.fn();
  await expect(deployRevision({ target, recorded: target, force: false, current: async () => false,
    clear, apply, smoke: async () => { throw new Error("冒煙失敗"); }, record,
  })).rejects.toThrow("冒煙失敗");
  expect(clear).toHaveBeenCalledOnce();
  expect(apply).toHaveBeenCalledOnce();
  expect(record).not.toHaveBeenCalled();
});

it.each(["app", "執行器"])("%s 即使健康，舊版或沒有版本的冒煙檢查仍失敗並提示處理方式", (service) => {
  for (const revision of [old, undefined]) {
    expect(revisionCheck(service, health(revision), target)).toMatchObject({ ok: false, detail: expect.stringContaining("npm run deploy") });
  }
  expect(revisionCheck(service, health(target), target).ok).toBe(true);
});
