import { describe, expect, it } from "vitest";
import { attributeMissingToNumbers, normalizePhone, type SweepLongCall } from "./ghl-sweep";

function call(p: Partial<SweepLongCall> & { from_number: string | null }): SweepLongCall {
  return {
    message_id: Math.random().toString(36).slice(2),
    conversation_id: "c",
    contact_id: "k",
    contact_name: "Seller",
    user_id: "u1",
    user_name: "Lily Magdy",
    direction: "outbound",
    status: "completed",
    started_at: "2026-12-15T20:43:45.915Z",
    seconds: 1506,
    to_number: "+16512072881",
    in_app: null,
    ...p,
  };
}

describe("normalizePhone", () => {
  it("strips formatting and keeps the plus", () => {
    expect(normalizePhone("+1 (915) 455-3954")).toBe("+19154553954");
    expect(normalizePhone(undefined)).toBeNull();
    expect(normalizePhone("ext")).toBeNull();
  });
});

describe("attributeMissingToNumbers", () => {
  it("flags a number whose every long call went missing, not one that also delivered", () => {
    const good = "+12053798742";
    const bad = "+19154553954";
    const calls = [
      call({ from_number: good, in_app: { call_id: "a", transcript_status: "ready", status: "scored", scored: true } }),
      call({ from_number: good }), // one miss from an otherwise-working number
      call({ from_number: bad }),
      call({ from_number: bad }),
    ];
    const { by_number, suspect_numbers } = attributeMissingToNumbers(calls);
    expect(suspect_numbers).toEqual([bad]);
    const badStats = by_number.find((s) => s.number === bad)!;
    expect(badStats).toMatchObject({ long_calls: 2, in_app: 0, missing: 2, users: ["Lily Magdy"] });
    expect(calls[2].hint).toMatch(/recording is probably OFF/);
    expect(calls[1].hint).toMatch(/delivered 1 other long call/);
    expect(calls[0].hint).toBeUndefined();
  });

  it("uses the dialed-in number for inbound calls and tolerates missing numbers", () => {
    const calls = [
      call({ direction: "inbound", from_number: "+15551234567", to_number: "+19454035667" }),
      call({ from_number: null }),
    ];
    const { suspect_numbers } = attributeMissingToNumbers(calls);
    expect(suspect_numbers).toEqual(["+19454035667"]);
    expect(calls[1].hint).toMatch(/no dialing number/);
  });
});
