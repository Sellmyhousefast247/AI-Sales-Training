import Anthropic from "@anthropic-ai/sdk";
import {
  SCORING_SYSTEM_PROMPT,
  SCORE_CALL_TOOL,
  buildScriptSystemBlock,
  buildUserMessage,
} from "./prompts";
import { scorecardOutputSchema, type ParsedScorecard } from "./schema";
import { ROAD_TO_DEAL_STEPS } from "@/lib/types";
import { lenientJsonParse, jsonParseFailure } from "./json-repair";

const MODEL = process.env.ANTHROPIC_MODEL_PRIMARY ?? "claude-sonnet-4-6";

let _client: Anthropic | null = null;
function client() {
  if (!_client) {
    _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
  }
  return _client;
}

export interface ScoreCallInput {
  companyName: string;
  repName: string;
  callType: string;
  leadSource?: string | null;
  callDatetime: string;
  sellerName?: string | null;
  transcript: string;
  scriptContent?: string | null;
  presetOverrides?: string | null;
  /**
   * How many scoring attempts this call has already had. A retry skips the
   * deterministic temperature-0 pass: it would reproduce the earlier failed
   * output verbatim (and bill for it again).
   */
  priorAttempts?: number;
}

export interface ScoreCallResult {
  parsed: ParsedScorecard;
  raw: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const PRICING = {
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0 },
} as const;

function estimateCost(model: string, input: number, output: number) {
  const p = (PRICING as Record<string, { input: number; output: number }>)[model];
  if (!p) return 0;
  return (input / 1_000_000) * p.input + (output / 1_000_000) * p.output;
}

/**
 * Model used to re-emit a scorecard whose JSON the primary model mangled
 * beyond text repair. It only reformats — no transcript, no judgement — so a
 * small fast model is enough (~6k output tokens, well under a minute).
 */
const REPAIR_MODEL = process.env.ANTHROPIC_MODEL_REPAIR ?? "claude-haiku-4-5-20251001";

/**
 * The model intermittently JSON-encodes values that should be native — an
 * object handed back as a string (e.g. step_scores), or even an enum scalar
 * returned quoted (deal_risk: "\"high\""). Recursively decode any string
 * that is itself valid (or repairable) JSON so validation sees the real
 * shape regardless of which field the model wrapped.
 */
export function deepUnwrap(val: unknown): unknown {
  if (typeof val === "string") {
    let s = val.trim();
    if (s.startsWith("```")) {
      s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    }
    const looksEncoded =
      s.startsWith("{") ||
      s.startsWith("[") ||
      (s.length > 1 && s.startsWith('"') && s.endsWith('"'));
    if (looksEncoded) {
      const decoded = lenientJsonParse(s);
      return decoded === undefined ? val : deepUnwrap(decoded);
    }
    return val;
  }
  if (Array.isArray(val)) return val.map(deepUnwrap);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = deepUnwrap(v);
    }
    return out;
  }
  return val;
}

/**
 * Normalise a raw score_call tool input into the shape the schema expects:
 * decode stringified fields, then hoist a whole scorecard that the model
 * nested inside step_scores (long calls do this — as an object or a string).
 */
export function coerceScorecardInput(raw: unknown): Record<string, unknown> {
  let coerced = deepUnwrap(raw) as Record<string, unknown>;
  const nested = coerced?.step_scores as any;
  if (nested && typeof nested === "object" && !Array.isArray(nested) && "step_scores" in nested) {
    coerced = { ...coerced, ...nested };
  }
  return coerced;
}

function validationDetail(coerced: Record<string, unknown>, issues: { path: PropertyKey[]; message: string }[]) {
  return issues.slice(0, 3).map((iss) => {
    const key = String(iss.path[0] ?? "");
    const v = (coerced as any)[key];
    const sample = typeof v === "string" ? v.slice(0, 300) : JSON.stringify(v)?.slice(0, 300);
    const why = typeof v === "string" && /^[\[{]/.test(v.trim()) ? `; parse=${jsonParseFailure(v.trim()).slice(0, 300)}` : "";
    return `${iss.path.join(".")}: ${iss.message}; type=${typeof v}; len=${typeof v === "string" ? v.length : "n/a"}${why}; sample=${sample}`;
  });
}


/**
 * Latest point (ms since scoring started) at which a model-assisted repair is
 * still attempted. The Vercel function is capped at 300s; a long first pass
 * takes ~150s and the repair ~30-60s on the small model.
 */
const REPAIR_DEADLINE_MS = Number(process.env.SCORING_REPAIR_DEADLINE_MS ?? 200_000);

/**
 * Ask the small model to re-emit a malformed scorecard as native JSON via the
 * same score_call tool. Returns undefined on any failure — callers then fall
 * back to the original validation error.
 */
async function repairWithModel(
  rawInput: unknown
): Promise<{ input: unknown; inputTokens: number; outputTokens: number } | undefined> {
  try {
    const blob = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    const resp = await client().messages.create({
      model: REPAIR_MODEL,
      max_tokens: 12000,
      temperature: 0,
      system:
        "You convert a malformed scorecard into a valid score_call tool call. " +
        "Preserve every score, quote and sentence EXACTLY as written — do not " +
        "re-score, shorten, or add content. Fix only the structure: every field " +
        "must be native JSON (step_scores and critical_breakpoint as objects, " +
        "list fields as arrays, numbers as numbers, enums as bare strings). If " +
        "the whole scorecard is nested inside step_scores, un-nest it. If " +
        "total_score or final_score is missing, compute them from the ten step " +
        "scores (sum, and sum/10).",
      tools: [SCORE_CALL_TOOL as unknown as Anthropic.Tool],
      tool_choice: { type: "tool", name: "score_call" },
      messages: [{ role: "user", content: `Malformed scorecard:\n\n${blob.slice(0, 120_000)}` }],
    });
    const toolUse = resp.content.find((c) => c.type === "tool_use") as Anthropic.ToolUseBlock | undefined;
    if (!toolUse || resp.stop_reason === "max_tokens") return undefined;
    return {
      input: toolUse.input,
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
    };
  } catch {
    return undefined;
  }
}

export async function scoreCall(input: ScoreCallInput): Promise<ScoreCallResult> {
  const userMessage = buildUserMessage(input);

  const NUDGE =
    "IMPORTANT: Call the score_call tool with every field as NATIVE JSON — " +
    "step_scores and critical_breakpoint as JSON objects, the array fields as " +
    "JSON arrays, and enum/number/string fields as bare values. Do NOT return " +
    "any field as a quoted/escaped JSON string or wrapped in code fences.";

  const started = Date.now();
  const attempt = async (temperature: number, nudge: boolean) => {
    const resp = await client().messages.create({
      model: MODEL,
      // A valid scorecard is ~4-6k output tokens. 12k leaves generous room
      // while capping the cost of a pathological run at ~1/3 of the old 32k
      // ceiling (output is the expensive side: $15/M on sonnet). The
      // max_tokens truncation guard below still retries the rare overflow.
      max_tokens: 12000,
      temperature,
      // Prompt caching uses a SDK property the 0.32.x types don't yet
      // expose; cast keeps the runtime API call shape correct. cache_control
      // on the LAST system block caches the whole prefix (system prompt +
      // company script — the ~18k-token constant part of every request), so
      // back-to-back scorings bill that chunk at 10%.
      system: [
        {
          type: "text",
          text: SCORING_SYSTEM_PROMPT,
        } as unknown as Anthropic.TextBlockParam,
        ...(input.scriptContent
          ? [
              {
                type: "text",
                text: buildScriptSystemBlock(input.scriptContent),
                cache_control: { type: "ephemeral" },
              } as unknown as Anthropic.TextBlockParam,
            ]
          : [
              {
                type: "text",
                text: "No company reference script provided.",
                cache_control: { type: "ephemeral" },
              } as unknown as Anthropic.TextBlockParam,
            ]),
      ],
      tools: [SCORE_CALL_TOOL as unknown as Anthropic.Tool],
      tool_choice: { type: "tool", name: "score_call" },
      messages: nudge
        ? [
            { role: "user", content: userMessage },
            { role: "user", content: NUDGE },
          ]
        : [{ role: "user", content: userMessage }],
    });

    const toolUse = resp.content.find((c) => c.type === "tool_use") as
      | Anthropic.ToolUseBlock
      | undefined;
    if (!toolUse) throw new Error("No tool_use block in scoring response");

    // If the model hit the output-token ceiling, the tool JSON is truncated and
    // nested objects come back as unparseable strings. Surface that clearly so
    // the caller retries rather than reporting a confusing schema error.
    if (resp.stop_reason === "max_tokens") {
      throw new Error(
        "Scoring response was truncated (hit max output tokens) — retrying"
      );
    }

    let coerced = coerceScorecardInput(toolUse.input);
    let validated = scorecardOutputSchema.safeParse(coerced);
    let inputTokens = resp.usage.input_tokens;
    let outputTokens = resp.usage.output_tokens;
    let costUsd = estimateCost(MODEL, inputTokens, outputTokens);
    let modelUsed: string = MODEL;

    if (!validated.success) {
      const firstDetail = validationDetail(coerced, validated.error.issues);
      // Text repair wasn't enough (typically step_scores is still an
      // unparseable string). Before giving up on a pass that may have cost
      // 2+ minutes, have a small model re-emit the SAME content as native
      // JSON — pure reformatting, no re-judging — when the budget allows.
      const elapsed = Date.now() - started;
      if (elapsed < REPAIR_DEADLINE_MS) {
        const repaired = await repairWithModel(toolUse.input);
        if (repaired) {
          coerced = coerceScorecardInput(repaired.input);
          validated = scorecardOutputSchema.safeParse(coerced);
          inputTokens += repaired.inputTokens;
          outputTokens += repaired.outputTokens;
          costUsd += estimateCost(REPAIR_MODEL, repaired.inputTokens, repaired.outputTokens);
          modelUsed = `${MODEL}+repair:${REPAIR_MODEL}`;
        }
      }
      if (!validated.success) {
        // Surface WHAT the model sent for the failing field(s) so a repeat
        // failure on a long call is diagnosable from the error alone.
        const detail = validationDetail(coerced, validated.error.issues);
        throw new Error(
          `scorecard validation failed (stop_reason=${resp.stop_reason}, out_tokens=${resp.usage?.output_tokens}, repair=${
            elapsed < REPAIR_DEADLINE_MS ? "tried" : "skipped (budget)"
          }) :: ${detail.join(" || ")} || before-repair: ${firstDetail[0] ?? ""}`
        );
      }
    }
    const parsed = validated.data;

    // Authoritative recompute of total + final from individual step scores.
    // The model is instructed to return them but we never trust derived math.
    const sum = ROAD_TO_DEAL_STEPS.reduce(
      (acc, k) => acc + parsed.step_scores[k].score,
      0
    );
    parsed.total_score = sum;
    parsed.final_score = round(sum / 10, 1);

    return {
      parsed,
      raw: toolUse.input,
      model: modelUsed,
      inputTokens,
      outputTokens,
      costUsd,
    } as ScoreCallResult;
  };

  // First pass is deterministic (temperature 0). If the model produced malformed
  // or mis-encoded output, retrying at temperature 0 would reproduce it verbatim,
  // so subsequent passes raise temperature and add a native-JSON nudge to break
  // the model out of the bad-output rut.
  // The native-JSON nudge rides on the FIRST pass so the problematic calls
  // succeed immediately (clean native JSON is also smaller/faster to generate
  // than the escaped-string form, keeping a single pass well under the 300s
  // function limit). The second pass only differs by temperature, as a fallback
  // for the rare transient parse miss.
  //
  // A call that already had a scoring attempt skips the temperature-0 pass
  // entirely. When a slow first pass (>PASS_BUDGET_MS) fails, the second pass
  // is skipped and the retry job re-runs the call in a fresh invocation — and
  // at temperature 0 that fresh run produced the identical failing output
  // every time (Nov 27-28: same call re-scored every 5 minutes for 30 hours).
  const isRetry = (input.priorAttempts ?? 0) > 0;
  const passes: Array<{ temperature: number; nudge: boolean }> = isRetry
    ? [
        { temperature: 0.6, nudge: true },
        { temperature: 0.6, nudge: true },
      ]
    : [
        { temperature: 0, nudge: true },
        { temperature: 0.6, nudge: true },
      ];
  // Time budget: the Vercel function (and the cron piggyback) is capped at
  // 300s. A long transcript (40+ min) can take 2-4 min per pass, so a second
  // pass after a slow failed first pass would blow the cap and strand the call
  // at "scoring" with nothing recorded. If the first pass used most of the
  // budget, fail fast instead — the retry job picks the call up again in a
  // fresh invocation (at temperature 0.6, see isRetry above), which is
  // strictly better than a silent timeout.
  const PASS_BUDGET_MS = Number(process.env.SCORING_SECOND_PASS_CUTOFF_MS ?? 130_000);
  let lastErr: unknown;
  for (const [i, pass] of passes.entries()) {
    if (i > 0 && Date.now() - started > PASS_BUDGET_MS) {
      throw new Error(
        `scoring pass ${i} skipped — ${Math.round((Date.now() - started) / 1000)}s already used; ` +
          `will retry in a fresh run (${String((lastErr as any)?.message ?? lastErr).slice(0, 1200)})`
      );
    }
    try {
      return await attempt(pass.temperature, pass.nudge);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function round(n: number, places: number) {
  const f = Math.pow(10, places);
  return Math.round(n * f) / f;
}
