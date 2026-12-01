import type { InteractionHost, QuestionSpec } from "../../core/types.js";

import type { FormChoice, FormField, FormRequest, FormResponse } from "../acp/connection.js";

function choices(field: FormField): FormChoice[] {
  const titled = field.type === "array" ? field.items?.anyOf : field.oneOf;
  const values = field.type === "array" ? field.items?.enum : field.enum;
  return titled ?? (values ?? []).map(value => ({ const: value, title: value }));
}

/** AGY emits a flat form, with an optional <key>_other text field alongside each choice. */
export async function answerForm(req: FormRequest, host: InteractionHost): Promise<FormResponse> {
  const schema = req.requestedSchema;
  if (schema?.type !== "object" || !schema.properties) return { action: "decline" };
  const fields = new Map(Object.entries(schema.properties));
  const companions = new Set<string>();
  for (const [key, field] of fields) {
    const other = key + "_other";
    const companion = fields.get(other);
    if (choices(field).length && companion?.type === "string" && !choices(companion).length && !schema.required?.includes(other)) {
      companions.add(other);
    }
  }

  const cards = [];
  for (const [key, field] of fields) {
    if (companions.has(key)) continue;
    const options = choices(field);
    if (field.type !== "string" && !(field.type === "array" && options.length)) return { action: "decline" };
    const other = companions.has(key + "_other") ? key + "_other" : undefined;
    const labels = new Map(options.map(o => [o.title, o.const]));
    if (labels.size !== options.length) return { action: "decline" };
    const question: QuestionSpec = {
      id: String(cards.length), header: "问题 " + (cards.length + 1), question: field.title || field.description || key,
      options: options.map(o => ({ label: o.title, description: o.description })),
      multiSelect: field.type === "array", allowOther: !!other || !options.length,
    };
    cards.push({ key, field, question, labels, other });
  }
  if (!cards.length) return { action: "decline" };
  const decision = await host({ kind: "question", title: req.message || "Antigravity 想确认一下", questions: cards.map(c => c.question) });
  if (decision.settlement !== "answered") return { action: decision.settlement === "skipped" ? "decline" : "cancel" };

  const content: Record<string, string | string[]> = Object.create(null);
  for (const { key, field, labels, other, question } of cards) {
    const answers = decision.answers[question.id] ?? [];
    if (!answers.length) continue;
    if (!labels.size) content[key] = answers[0]!;
    else if (answers.every(a => labels.has(a))) {
      const values = answers.map(a => labels.get(a)!);
      if (values.length < (field.minItems ?? 0) || values.length > (field.maxItems ?? Infinity)) return { action: "decline" };
      content[key] = question.multiSelect ? values : values[0]!;
    } else if (other && answers.length === 1) content[other] = answers[0]!;
    else return { action: "decline" };
  }
  if (schema.required?.some(key => !Object.hasOwn(content, key))) return { action: "decline" };
  return { action: "accept", content };
}
