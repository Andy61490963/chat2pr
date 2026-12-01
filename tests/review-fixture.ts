export function reviewDecision(findings: string[] = []) {
  return {
    passed: findings.length === 0,
    blocker: findings.length ? "change" : "none",
    evidenceBasis: "none",
    evidenceRequest: "none",
    findings,
    notes: [],
  };
}
