/** 依這次更新改到的檔案決定部署要做哪些事。 */
export function deployPlan(
  changed: string[],
  options?: { restartHost?: boolean },
): { install: boolean; host: "runner" | "all"; workerChanged: boolean };

export function revisionCheck(service: string, response: { status: number; body: string }, target: string): { ok: boolean; detail: string };
export function deployRevision(options: {
  target: string; recorded: string | undefined; force: boolean;
  current(): Promise<boolean>; clear(): void; apply(): Promise<Date | void>;
  smoke(readyAt?: Date | void): Promise<void>; record(): void;
}): Promise<void>;
