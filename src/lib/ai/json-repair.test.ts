import { describe, it, expect } from "vitest";
import { lenientJsonParse, repairJsonText } from "./json-repair";
import { coerceScorecardInput } from "./score-call";
import { scorecardOutputSchema } from "./schema";
import { ROAD_TO_DEAL_STEPS } from "@/lib/types";

function fullScorecard() {
  return {
    step_scores: Object.fromEntries(
      ROAD_TO_DEAL_STEPS.map((k) => [
        k,
        { score: 5, justification: `She said "I'm driving" so the ${k} step was cut short.`, supporting_quote: "" },
      ])
    ),
    critical_breakpoint: { quote: "q", step_failed: "intro", why_it_caused_loss: "w", what_should_have_happened: "s" },
    what_was_done_well: "good",
    areas_for_improvement: [{ rep_said: "a", issue: "b", better_approach: "c", corrected_script: "d" }],
    missed_opportunities: [],
    improved_call_flow_summary: "f",
    suggested_followup_sms: "s",
    suggested_followup_email: "e",
    coaching_notes_manager: "m",
    coaching_notes_rep: "r",
    deal_risk: "high",
    conversion_probability: 20,
    recommended_next_action: "n",
  };
}

describe("repairJsonText / lenientJsonParse", () => {
  it("passes valid JSON through unchanged", () => {
    expect(lenientJsonParse('{"a":1,"b":[1,2]}')).toEqual({ a: 1, b: [1, 2] });
  });

  it("escapes an unescaped double quote inside a string", () => {
    const bad = '{"justification": "He said "I am driving" so we stopped.", "score": 5}';
    expect(lenientJsonParse(bad)).toEqual({ justification: 'He said "I am driving" so we stopped.', score: 5 });
  });

  it("escapes raw newlines and tabs inside strings and drops trailing commas", () => {
    const bad = '{"a": "line1\nline2\tx",\n "b": 2,\n}';
    expect(lenientJsonParse(bad)).toEqual({ a: "line1\nline2\tx", b: 2 });
  });

  it("closes a truncated object", () => {
    const bad = '{"intro": {"score": 5, "justification": "cut off mid sent';
    expect(lenientJsonParse(bad)).toEqual({ intro: { score: 5, justification: "cut off mid sent" } });
  });

  it("strips a ```json fence", () => {
    expect(lenientJsonParse('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("returns undefined for hopeless input", () => {
    expect(lenientJsonParse("not json at all")).toBeUndefined();
    expect(repairJsonText("{}")).toBe("{}");
  });
});

describe("coerceScorecardInput", () => {
  it("decodes a step_scores JSON string that contains embedded quotes", () => {
    const sc = fullScorecard();
    // Pretty-printed with the inner quotes left unescaped — what the model emits.
    const stepStr = JSON.stringify(sc.step_scores, null, 2).replace(/\\"/g, '"');
    expect(() => JSON.parse(stepStr)).toThrow();
    const coerced = coerceScorecardInput({ ...sc, step_scores: stepStr });
    const v = scorecardOutputSchema.safeParse(coerced);
    expect(v.success).toBe(true);
    if (v.success) expect(v.data.step_scores.intro.score).toBe(5);
  });

  it("hoists a whole scorecard nested inside step_scores as a string, without total/final", () => {
    const sc = fullScorecard();
    const nested = JSON.stringify(sc, null, 2).replace(/\\"/g, '"');
    const coerced = coerceScorecardInput({ step_scores: nested });
    const v = scorecardOutputSchema.safeParse(coerced);
    expect(v.success).toBe(true);
    if (v.success) expect(v.data.deal_risk).toBe("high");
  });

  it("accepts a scorecard with total_score/final_score omitted", () => {
    const v = scorecardOutputSchema.safeParse(fullScorecard());
    expect(v.success).toBe(true);
  });
});
