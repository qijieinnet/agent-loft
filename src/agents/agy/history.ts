// AGY replays the ask_question tool at its original position but omits the user's answer.
import { sql } from "../../core/db.js";
import type { HistoryMessage, InteractionOutcome, InteractionSpec } from "../../core/types.js";

type Card = NonNullable<HistoryMessage["question"]>;

export function saveAnswer(owner: string, session: string, toolId: string, spec: Extract<InteractionSpec, { kind: "question" }>, outcome: InteractionOutcome) {
  const selections: number[][] = [];
  const freeText: Record<number, string> = {};
  for (const [i, question] of spec.questions.entries()) {
    const picks: number[] = [];
    for (const answer of outcome.answers[question.id] ?? []) {
      const index = question.options.findIndex(o => o.label === answer);
      if (index >= 0) picks.push(index);
      else freeText[i] = answer;
    }
    selections.push(picks);
  }
  const card: Card = { id: toolId, title: spec.title, questions: spec.questions, selections, freeText, skipped: outcome.settlement !== "answered" };
  sql("INSERT OR REPLACE INTO agy_questions(owner,session_id,tool_id,card) VALUES (?,?,?,?)").run(owner, session, toolId, JSON.stringify(card));
}

export function savedCards(owner: string, session: string): Map<string, Card> {
  const rows = sql("SELECT tool_id, card FROM agy_questions WHERE owner=? AND session_id=?").all(owner, session) as { tool_id: string; card: string }[];
  return new Map(rows.map(row => [row.tool_id, JSON.parse(row.card) as Card]));
}
