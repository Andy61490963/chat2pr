interface FailureSignature {
  number: number;
  step: string;
  cause: string;
  issue: number;
}

const confirmed: readonly FailureSignature[] = [];

export type FlowFailure = Pick<FailureSignature, "step" | "cause">;

export function classifyFlowFailure(number: number, failure: FlowFailure | undefined, signatures = confirmed) {
  return signatures.find(entry => entry.number === number && entry.step === failure?.step && entry.cause === failure.cause)?.issue;
}

export function flowVerdict(number: number, passed: boolean, failure?: FlowFailure, signatures = confirmed) {
  if (passed) return { status: "passed", label: "通過" } as const;
  const issue = classifyFlowFailure(number, failure, signatures);
  return { status: "failed", label: issue ? `已知失敗（#${issue}）` : "失敗" } as const;
}

export function flowExitCode(results: readonly ReturnType<typeof flowVerdict>[]) {
  return results.every(result => result.status === "passed") ? 0 : 1;
}
