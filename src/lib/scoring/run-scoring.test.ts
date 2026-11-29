import { beforeEach, describe, expect, it, vi } from "vitest";

const scoreCall = vi.fn();
vi.mock("@/lib/ai/score-call", () => ({ scoreCall: (...a: unknown[]) => scoreCall(...a) }));

import { MAX_AUTO_SCORING_ATTEMPTS, runScoringForCall } from "./run-scoring";

/**
 * Minimal Supabase stand-in: every chain resolves to the canned result for its
 * table, and every update() payload is recorded so tests can assert on it.
 */
function fakeAdmin(opts: { attempts: number; updateError?: string }) {
  const updates: Array<Record<string, unknown>> = [];
  const results: Record<string, unknown> = {
    calls: {
      data: {
        id: "call-1",
        company_id: "co-1",
        rep_id: "rep-1",
        call_datetime: "2026-11-27T18:00:00Z",
        call_type: "outbound",
        lead_source: null,
        seller_name: "Seller",
        scoring_attempts: opts.attempts,
        reps: { full_name: "Rep" },
        companies: { name: "Co" },
        transcripts: { content: "REP: hello\nSELLER: hi" },
      },
      error: null,
    },
    scorecards: { data: null, error: null },
    company_settings: { data: null, error: null },
  };
  const chain = (table: string) => {
    let isUpdate = false;
    const c: any = {};
    for (const m of ["select", "eq", "neq", "in", "lt", "limit", "order"]) c[m] = () => c;
    c.update = (payload: Record<string, unknown>) => {
      isUpdate = true;
      if (table === "calls") updates.push(payload);
      return c;
    };
    const settle = () =>
      isUpdate
        ? { data: null, error: opts.updateError ? { message: opts.updateError } : null }
        : results[table] ?? { data: null, error: null };
    c.single = async () => settle();
    c.maybeSingle = async () => settle();
    c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(settle()).then(res, rej);
    return c;
  };
  return { admin: { from: (t: string) => chain(t) } as any, updates };
}

describe("runScoringForCall attempt cap", () => {
  beforeEach(() => {
    scoreCall.mockReset();
    scoreCall.mockRejectedValue(new Error("model output failed validation"));
  });

  it("does not call the model once automated attempts are exhausted", async () => {
    const { admin, updates } = fakeAdmin({ attempts: MAX_AUTO_SCORING_ATTEMPTS });
    const r = await runScoringForCall(admin, "call-1", { actorUserId: null });
    expect(r.ok).toBe(false);
    expect(scoreCall).not.toHaveBeenCalled();
    expect(updates).toEqual([{ scoring_status: "failed" }]);
  });

  it("records the attempt before calling the model and passes the prior count", async () => {
    const { admin, updates } = fakeAdmin({ attempts: 1 });
    await runScoringForCall(admin, "call-1", { actorUserId: null });
    expect(updates[0]).toEqual({ scoring_status: "scoring", scoring_attempts: 2 });
    expect(scoreCall).toHaveBeenCalledTimes(1);
    expect(scoreCall.mock.calls[0][0]).toMatchObject({ priorAttempts: 1 });
  });

  it("does not call the model when the attempt cannot be recorded", async () => {
    const { admin } = fakeAdmin({ attempts: 0, updateError: "column scoring_attempts does not exist" });
    const r = await runScoringForCall(admin, "call-1", { actorUserId: null });
    expect(r).toMatchObject({ ok: false, code: "internal" });
    expect(scoreCall).not.toHaveBeenCalled();
  });

  it("lets a user-triggered score through past the cap and restarts the count", async () => {
    const { admin, updates } = fakeAdmin({ attempts: MAX_AUTO_SCORING_ATTEMPTS + 4 });
    await runScoringForCall(admin, "call-1", { actorUserId: "user-1" });
    expect(updates[0]).toEqual({ scoring_status: "scoring", scoring_attempts: 1 });
    expect(scoreCall).toHaveBeenCalledTimes(1);
  });
});
