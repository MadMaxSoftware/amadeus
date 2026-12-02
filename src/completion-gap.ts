/**
 * A goal may be accepted as complete only when the last unmet gap an earlier
 * iteration recorded (its remainingCriterion) is accounted for: shown done, or
 * reclassified with a reason, in the completing decision. A worker's bare
 * "complete" after a recorded gap keeps the goal open for one completion check.
 */
const STOP_WORDS = new Set(["still", "missing", "from", "with", "that", "this", "these", "those", "have", "been", "into", "only",
  "when", "then", "than", "they", "them", "their", "there", "where", "which", "while", "should", "would", "could", "must",
  "does", "done", "each", "every", "some", "more", "most", "other", "after", "before", "under", "over", "also", "until", "unmet",
  "remaining", "remain", "remains", "evidence", "criterion", "gap", "needs", "need", "exist", "exists", "lack", "lacks", "yet"]);

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 4 && !STOP_WORDS.has(word));
}

/** The completing decision names most of the gap's subject matter (done, or reclassified with a reason). */
export function gapAccountedFor(gap: string, decision: { summary?: string | null; evidence?: string[] | null; nextStreamObjective?: string | null }): boolean {
  const needed = [...new Set(words(gap))];
  if (needed.length === 0) return true;
  const text = [decision.summary ?? "", ...(decision.evidence ?? []), decision.nextStreamObjective ?? ""].join("\n").toLowerCase();
  // Match on a word's stem, so "reported" accounts for "report" and "ordered" for "orders".
  const found = needed.filter((word) => text.includes(word.slice(0, Math.max(4, Math.min(word.length, 5)))));
  return found.length / needed.length >= 0.6;
}

export function completionCheckObjective(gap: string): string {
  return `Completion check for the persistent goal. An earlier iteration recorded this unmet gap, and the last "complete" decision did not account for it: ${gap}\nCheck it against the current code, tests and saved evidence. If it is done, complete again and name the gap with the evidence that closes it. If it no longer applies, complete and state the gap with the reason it was reclassified. Otherwise close it, verify, and then complete.`;
}
