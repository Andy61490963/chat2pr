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

export function flowExitCode(results: readonly boolean[]) {
  return results.every(Boolean) ? 0 : 1;
}
