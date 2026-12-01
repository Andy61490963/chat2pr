import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import type {
  DraftStep,
  PlanSelection,
  PlanTarget,
  SpecPlan,
} from "../../shared/spec-plan.js";
import { planStatusLabels } from "../../shared/status-glossary.js";
import { ConfirmButton } from "./confirm";
import { message, type Request, type State } from "./shared";

export type PlanEntry = { groupId: string } & (
  { source: PlanSelection } | { id: string }
);
type Props = {
  state: State;
  request: Request;
  entry: PlanEntry;
  close: () => void;
  changed: () => unknown;
  bind: () => void;
};
const touch = "min-h-11 min-w-11";

function TargetForm({
  state,
  entry,
  plan,
  busy,
  submit,
  bind,
}: {
  state: State;
  entry: PlanEntry;
  plan: SpecPlan | null;
  busy: boolean;
  submit: (target: PlanTarget) => void;
  bind: () => void;
}) {
  const group = state.groups.find((g) => g.id === entry.groupId);
  const projects = state.projects.filter(
    (p) =>
      group?.project_ids.includes(p.id) &&
      p.enabled &&
      p.validated_at &&
      !p.repo_missing_at,
  );
  const [projectId, setProject] = useState(
    plan?.target.projectId ?? (projects.length === 1 ? projects[0].id : ""),
  );
  const project = projects.find((p) => p.id === projectId);
  const [branch, setBranch] = useState(
    plan?.target.branch ?? project?.base_branch ?? "",
  );
  if (!projects.length)
    return (
      <div className="grid gap-2">
        <p>這個群組尚未綁定可用專案。請先確認群組綁定與專案驗證。</p>
        <Button variant="outline" className={touch} onClick={bind}>
          前往群組設定
        </Button>
      </div>
    );
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (project && group?.binding_version && branch.trim())
          submit({
            projectId,
            branch: branch.trim(),
            configVersion: project.config_version,
            bindingVersion: group.binding_version,
          });
      }}
    >
      <label className="grid gap-1">
        目標專案
        <NativeSelect
          className={touch}
          value={projectId}
          required
          onChange={(e) => {
            setProject(e.target.value);
            setBranch(
              projects.find((p) => p.id === e.target.value)?.base_branch ?? "",
            );
          }}
        >
          <option value="">請選擇專案</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}（{p.repo}）
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="grid gap-1">
        目標分支
        <Input
          className={touch}
          value={branch}
          required
          onChange={(e) => setBranch(e.target.value)}
        />
      </label>
      <Button
        className={touch}
        disabled={busy || !project || !branch.trim() || !group?.binding_version}
      >
        確認專案與分支，開始規劃
      </Button>
    </form>
  );
}

function Steps({
  plan,
  busy,
  save,
}: {
  plan: SpecPlan;
  busy: boolean;
  save: (change: object) => void;
}) {
  const [steps, setSteps] = useState(plan.steps);
  const [removed, setRemoved] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState("");
  const [reason, setReason] = useState("");
  const [excluded, setExcluded] = useState<Record<string, string>>({});
  const editable = plan.status === "ready" || plan.status === "incomplete";
  const changed =
    steps.length !== plan.steps.length ||
    steps.some(
      (step, n) =>
        step.key !== plan.steps[n]?.key || step.batch !== plan.steps[n]?.batch,
    ) ||
    Object.values(excluded).some((reason) => reason.trim());
  function move(n: number, offset: number) {
    const next = [...steps];
    // 交換位置時保留該位置的批次，跨批的順序仍然連續。
    next[n] = { ...steps[n + offset], batch: steps[n].batch };
    next[n + offset] = { ...steps[n], batch: steps[n + offset].batch };
    setSteps(next);
  }
  const adjustment = (s: DraftStep, n: number) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        className={touch}
        variant="outline"
        disabled={busy || n === 0}
        onClick={() => move(n, -1)}
      >
        上移<span className="sr-only"> {s.title}</span>
      </Button>
      <Button
        className={touch}
        variant="outline"
        disabled={busy || n === steps.length - 1}
        onClick={() => move(n, 1)}
      >
        下移<span className="sr-only"> {s.title}</span>
      </Button>
      <label className="flex items-center gap-1">
        批次<span className="sr-only"> {s.title}</span>
        <Input
          type="number"
          min={1}
          max={20}
          className="min-h-11 w-16"
          value={s.batch || ""}
          onChange={(e) =>
            setSteps(
              steps.map((step) =>
                step === s ? { ...s, batch: Number(e.target.value) } : step,
              ),
            )
          }
        />
      </label>
      <Button
        variant="ghost"
        className={touch}
        onClick={() => {
          setRemoving(s.key);
          setReason("");
        }}
      >
        移除<span className="sr-only"> {s.title}</span>
      </Button>
    </div>
  );
  return (
    <div className="grid gap-3">
      <ol className="grid gap-3">
        {steps.map((s, n) => (
          <li key={s.key} className="grid min-w-0 gap-2 rounded-md border p-3">
            <p className="text-xs text-muted-foreground">
              第 {s.batch} 批，第 {n + 1} 步
            </p>
            <h3 className="font-semibold">{s.title}</h3>
            <p>{s.summary}</p>
            <p>排序理由：{s.reason}</p>
            <p>
              來源項目：
              {plan.items
                .filter((i) => s.itemIds.includes(i.id))
                .map((i) => i.title)
                .join("、")}
            </p>
            {s.risks.length > 0 && (
              <p className="text-warn">風險：{s.risks.join("；")}</p>
            )}
            {editable && adjustment(s, n)}
            {removing === s.key && (
              <div className="grid gap-2">
                <label>
                  移除原因
                  <Input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={500}
                  />
                </label>
                <Button
                  variant="outline"
                  className={touch}
                  disabled={!reason.trim()}
                  onClick={() => {
                    setSteps(steps.filter((x) => x !== s));
                    setRemoved({ ...removed, [s.key]: reason.trim() });
                    setRemoving("");
                  }}
                >
                  確認移除此步驟
                </Button>
              </div>
            )}
          </li>
        ))}
      </ol>
      {editable &&
        plan.items
          .filter(
            (i) =>
              !plan.exclusions[i.id] &&
              !plan.steps.some((s) => s.itemIds.includes(i.id)),
          )
          .map((i) => (
            <label key={i.id}>
              排除「{i.title}」的原因
              <Input
                value={excluded[i.id] ?? ""}
                maxLength={500}
                onChange={(e) =>
                  setExcluded({ ...excluded, [i.id]: e.target.value })
                }
              />
            </label>
          ))}
      {editable && changed && (
        <Button
          className={touch}
          disabled={busy}
          onClick={() =>
            save({
              action: "edit",
              order: steps.map(({ key, batch }) => ({ key, batch })),
              removed,
              excluded: Object.fromEntries(
                Object.entries(excluded).filter(([, reason]) => reason.trim()),
              ),
            })
          }
        >
          儲存調整
        </Button>
      )}
      {plan.items
        .filter(
          (i) => i.risks.length && !steps.some((s) => s.itemIds.includes(i.id)),
        )
        .map((i) => (
          <p className="text-warn" key={i.id}>
            「{i.title}」的風險：{i.risks.join("、")}
          </p>
        ))}
      <h3 className="font-semibold">驗收對照</h3>
      <ul className="divide-y">
        {plan.items.filter(i => !plan.exclusions[i.id]).flatMap((i) =>
          i.acceptance.map((a) => (
            <li className="py-2" key={a.id}>
              {a.text}
              <span className="block text-muted-foreground">
                {steps
                  .filter((s) => s.covers.includes(a.id))
                  .map((s) => s.title)
                  .join("、") || "尚未安排步驟"}
              </span>
            </li>
          )),
        )}
      </ul>
      {plan.items
        .filter((i) => plan.exclusions[i.id])
        .map((i) => (
          <div key={i.id}>
              <p>已排除「{i.title}」：{plan.exclusions[i.id]}</p>
              <ul>{[...i.acceptance.map(a => a.text), ...i.missing, ...i.risks].map((text,n) => <li key={n}>{text}</li>)}</ul>
              {editable && <Button type="button" variant="outline" className={touch} disabled={busy || changed} onClick={() => save({action:"edit", order:steps.map(({key,batch})=>({key,batch})), removed:{}, restoreExcluded:[i.id]})}>取消排除「{i.title}」</Button>}
            </div>
        ))}
      {plan.gaps.length > 0 && (
        <div>
          <h3 className="font-semibold">待補項目</h3>
          <ul>
            {plan.gaps.map((g, i) => (
              <li key={i}>{g}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function PlanDialog({
  state,
  entry,
  request,
  close,
  changed,
  bind,
}: Props) {
  const [plan, setPlan] = useState<SpecPlan | null>(null);
  const [confirm, setConfirm] = useState("source" in entry);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = plan?.id ?? ("id" in entry ? entry.id : null);
  const discardVersion = plan?.version ?? state.specPlans?.find(item => item.id === id)?.version;
  async function send(url: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      const next = await request<SpecPlan>(url, body ? "POST" : "GET", body);
      setPlan(next);
      setConfirm(false);
      if (body) void changed();
      if (next.status === "discarded") close();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if ("source" in entry) return;
    let live = true;
    request<SpecPlan>("/api/spec-plans/" + entry.id)
      .then((p) => {
        if (live) setPlan(p);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [entry, request]);
  useEffect(() => {
    if (!id || plan?.status !== "planning" || busy || confirm) return;
    let live = true;
    let timer: number;
    const poll = () => {
      request<SpecPlan>("/api/spec-plans/" + id)
        .then((next) => {
          if (live) { setError(""); setPlan(next); }
        })
        .catch((e) => {
          if (live) { setError(message(e)); timer = window.setTimeout(poll, 15000); }
        });
    };
    timer = window.setTimeout(poll, 15000);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [id, plan, busy, confirm, request]);
  function change(body: object) {
    if (plan)
      void send("/api/spec-plans/" + plan.id, {
        ...body,
        version: plan.version,
      });
  }
  function start(target: PlanTarget) {
    if (!plan && "source" in entry)
      void send("/api/spec-plans", {
        groupId: entry.groupId,
        source: entry.source,
        target,
      });
    if (plan) {
      const previous = plan.selection;
      const source =
        previous.kind === "list"
          ? {
              ...previous,
              version:
                state.pickLists?.find((l) => l.id === previous.id)?.version ??
                previous.version,
            }
          : {
              ...previous,
              tasks: previous.tasks.map((t) => ({
                id: t.id,
                version:
                  state.tasks.find((current) => current.id === t.id)?.version ??
                  t.version,
              })),
            };
      change({ action: "retry", source, target });
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-overlay overflow-y-auto text-sm wrap-anywhere sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>規格計畫草稿</DialogTitle>
          <DialogDescription>目前只能檢查，尚未開始修改</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        {plan && (
          <div className="flex flex-wrap items-center gap-2">
            <strong role="status">{planStatusLabels[plan.status]}</strong>
            <span>版本 {plan.version}</span>
            <span>
              {plan.target.projectId === null ? "專案已刪除" : state.projects.find((p) => p.id === plan.target.projectId)?.name}{" "}
              / {plan.target.branch}
            </span>
          </div>
        )}
        {confirm && plan && <p>重新規劃會清空目前的排除項目與原因。</p>}
          {plan?.detail && <p>{plan.detail}</p>}
        {confirm ? (
          <TargetForm
            state={state}
            entry={entry}
            plan={plan}
            busy={busy}
            submit={start}
            bind={bind}
          />
        ) : (
          <>
            {plan &&
              (plan.steps.length > 0 ||
                plan.status === "incomplete" ||
                plan.status === "ready") && (
                <Steps
                  key={plan.id + ":" + plan.version}
                  plan={plan}
                  busy={busy}
                  save={change}
                />
              )}
            <div className="flex flex-wrap gap-2">
              {id && (
                <Button
                  variant="outline"
                  className={touch}
                  disabled={busy}
                  onClick={() => void send("/api/spec-plans/" + id)}
                >
                  重新整理草稿
                </Button>
              )}
              {plan && (
                <>
                  <Button
                    variant="outline"
                    className={touch}
                    disabled={busy}
                    onClick={() => setConfirm(true)}
                  >
                    重新規劃
                  </Button>
                </>
              )}
              {id && discardVersion !== undefined && (
                <ConfirmButton
                  variant="ghost"
                  className={touch}
                  dialogActionClassName={touch}
                  disabled={busy}
                  title="捨棄這份草稿？"
                  description="原始清單與修改任務會保留，之後可以再次規劃。"
                  confirm="確認捨棄"
                  onConfirm={() => void send("/api/spec-plans/" + id, {action:"discard",version:discardVersion})}
                >
                  捨棄草稿
                </ConfirmButton>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
