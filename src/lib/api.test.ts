import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import { requestTimesWords, resetRequestTimes } from "./requestTimes";
import { problemOf } from "./problemWords";
import { tenderProblem } from "../register/registerWords";
import {
  beginPendingSignIn,
  clearOperationalSession,
  confirmPendingSignIn,
  getOperationalSession,
  HELD_REQUEST_WORDS,
  HeldRequestDroppedError,
  moveToOfflineCash,
  onSessionTokenRefused,
  onSignInEnded,
  SERVER_SESSION_WAIT_MS,
  setOperationalSession,
  type OperationalSession,
} from "./operationalSession";

vi.mock("./peakConfig", () => ({ getApiBaseUrl: () => "http://127.0.0.1:18080" }));

/** Yetu's 429, as fbc-peak's rate limiter writes it (internal/platform/httpx/ratelimit.go). */
function tooMany(retryAfter: string | null) {
  const headers = new Headers({ "Content-Type": "application/problem+json" });
  if (retryAfter !== null) headers.set("Retry-After", retryAfter);
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Too many requests.",
      status: 429,
      detail: "Too many requests. Try again in 41 seconds.",
      code: "RATE_LIMITED",
      request_id: "req-1",
    }),
    { status: 429, headers },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetRequestTimes();
});

describe("the transport", () => {
  it("times each answer from asking to reading it, refusals included (F-255)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "o1" }), { status: 201, headers: { "Content-Type": "application/json" } })));
    await createApiClient().POST("/api/v1/pos/orders/o1/items", { body: { quantity: 1 } });
    vi.stubGlobal("fetch", vi.fn(async () => tooMany("41")));
    await createApiClient().GET("/api/v1/pos/orders/o1");
    expect(requestTimesWords()).toMatch(/^Changes \d\.\d\d s · Look-ups \d\.\d\d s \(usual of the last 2\)$/);
  });

  it("sends a change of quantity as Yetu's PATCH, with its key and body (the stepper)", async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ id: "o1" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchSpy);
    const { createPosApi } = await import("./posApi");
    await createPosApi().setItemQuantity("o1", "i1", 3, 7, "key-1");
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:18080/api/v1/pos/orders/o1/items/i1");
    expect(init?.method).toBe("PATCH");
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe("key-1");
    expect(JSON.parse(String(init?.body))).toEqual({ quantity: 3, version: 7 });
  });

  // The owner, 2026-10-22: Print for bar -- the stations named go in the body; none, every new line.
  it("sends an order with the stations to print for, or none for every station", async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    const { createPosApi } = await import("./posApi");
    await createPosApi().sendOrder("o1", 4, "key-2", ["BAR"]);
    await createPosApi().sendOrder("o1", 4, "key-3");
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:18080/api/v1/pos/orders/o1/send");
    expect(JSON.parse(String(init?.body))).toEqual({ version: 4, stations: ["BAR"] });
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toEqual({ version: 4 });
  });


  it("carries Yetu's Retry-After with a 429's problem", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tooMany("42")));
    const result = await createApiClient().POST("/api/v1/pos/orders/o1/void", { body: {} });
    expect(result.error).toMatchObject({ code: "RATE_LIMITED", status: 429, retryAfterSeconds: 42 });
  });

  it("leaves the wait to the problem's own words when there is no header", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tooMany(null)));
    const result = await createApiClient().POST("/api/v1/pos/orders/o1/void", { body: {} });
    expect(result.error).toMatchObject({ code: "RATE_LIMITED", status: 429 });
    expect((result.error as { retryAfterSeconds?: number }).retryAfterSeconds).toBeUndefined();
  });
});

describe("a refusal's code reaches the words", () => {
  it("reads Yetu's application/problem+json as the problem it is", async () => {
    // A cashier without pos.payment.record, as Yetu refuses it.
    const refusal = {
      type: "about:blank",
      title: "Forbidden.",
      status: 403,
      detail: "permission denied",
      code: "FORBIDDEN",
      request_id: "req-2",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(refusal), { status: 403, headers: { "Content-Type": "application/problem+json" } })),
    );
    const result = await createApiClient().POST("/api/v1/pos/orders/o1/payments", { body: {} });
    expect(result.error).toMatchObject({ code: "FORBIDDEN", status: 403 });
    // The hooks throw `new Error(JSON.stringify(error))` (usePosData unwrap); the screens read it back.
    const thrown = new Error(JSON.stringify(result.error));
    expect(problemOf(thrown)).toMatchObject({ code: "FORBIDDEN" });
    expect(tenderProblem(thrown)?.words).toBe("Only a cashier or manager can take payment. Ask one to help.");
  });
});

/**
 * Plan C: the till opens on its own PIN check while Yetu makes the session.
 * Every request waits for that session, keyed to that sign-in, and is dropped
 * when the sign-in ends instead (Review Focus 1 and 5).
 */
describe("the session gate", () => {
  const PENDING: OperationalSession = {
    token: "", expiresAt: "", tenantId: "", propertyId: "p1", outletId: "o1", terminalId: "t1", staffId: "amina", assurance: "RESTRICTED",
  };
  const fromYetu = (staffId: string): OperationalSession => ({
    ...PENDING, token: `ops_${staffId}_${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", tenantId: "tn", staffId,
  });
  /** Answers as Yetu does: 401 to a request without a live token, else who asked. */
  function yetu(live: Set<string>) {
    return vi.fn(async (_url: string, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
      if (!live.has(token)) {
        return new Response(JSON.stringify({ status: 401, code: "POS_SESSION_UNAUTHORIZED", detail: "Sign in again on the registered terminal." }), {
          status: 401, headers: { "Content-Type": "application/problem+json" },
        });
      }
      return new Response(JSON.stringify({ askedBy: token }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
  }

  afterEach(() => {
    clearOperationalSession();
    vi.useRealTimers();
  });

  it("a request made while the sign-in is pending waits for Yetu's session and goes with its token", async () => {
    const amina = fromYetu("amina");
    const send = yetu(new Set([amina.token]));
    vi.stubGlobal("fetch", send);
    const pending = beginPendingSignIn({ ...PENDING });
    const asked = createApiClient().GET<{ askedBy: string }>("/api/v1/pos/orders");
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(confirmPendingSignIn(pending, amina)).toBe(true);
    expect((await asked).data?.askedBy).toBe(amina.token);
  });

  it("a second answer for a sign-in Yetu has already confirmed is not taken", () => {
    const pending = beginPendingSignIn({ ...PENDING });
    const first = fromYetu("amina");
    expect(confirmPendingSignIn(pending, first)).toBe(true);
    expect(confirmPendingSignIn(pending, { ...first, token: `ops_amina_again_${"y".repeat(40)}` })).toBe(false);
    expect(getOperationalSession()?.token).toBe(first.token);
  });

  it("an answer for another person is never taken, and the held request is dropped when the sign-in ends", async () => {
    const send = yetu(new Set());
    vi.stubGlobal("fetch", send);
    const pending = beginPendingSignIn({ ...PENDING });
    const asked = createApiClient().GET("/api/v1/pos/orders");
    expect(confirmPendingSignIn(pending, fromYetu("baraka"))).toBe(false);
    expect(getOperationalSession()?.token).toBe("");
    clearOperationalSession();
    await expect(asked).rejects.toBeInstanceOf(HeldRequestDroppedError);
    expect(send).not.toHaveBeenCalled();
  });

  it(`with no answer within ${SERVER_SESSION_WAIT_MS / 1000} s the sign-in ends: held requests are dropped and the device session is told`, async () => {
    vi.useFakeTimers();
    const send = yetu(new Set());
    vi.stubGlobal("fetch", send);
    const ended = vi.fn();
    const stop = onSignInEnded(ended);
    try {
      beginPendingSignIn({ ...PENDING });
      const asked = createApiClient().GET("/api/v1/pos/orders");
      const outcome = asked.then(() => "sent", (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(SERVER_SESSION_WAIT_MS - 1);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBeInstanceOf(HeldRequestDroppedError);
      expect(ended).toHaveBeenCalledWith({ kind: "no-answer" }, expect.objectContaining({ staffId: "amina" }));
      expect(getOperationalSession()).toBeNull();
      expect(send).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("a 401 ends the sign-in it was sent under, with Yetu's answer; one for an earlier sign-in ends nothing", async () => {
    const amina = fromYetu("amina");
    const baraka = fromYetu("baraka");
    const live = new Set([amina.token, baraka.token]);
    vi.stubGlobal("fetch", yetu(live));
    const ended = vi.fn();
    const stop = onSignInEnded(ended);
    try {
      setOperationalSession(amina);
      live.delete(amina.token);
      const refused = await createApiClient().GET("/api/v1/pos/orders");
      expect(refused.response.status).toBe(401);
      expect(ended).toHaveBeenCalledWith(
        { kind: "refused", problem: expect.objectContaining({ code: "POS_SESSION_UNAUTHORIZED" }) },
        amina,
      );
      expect(getOperationalSession()).toBeNull();

      // Amina's slow request is answered 401 after Baraka has signed in.
      ended.mockClear();
      setOperationalSession({ ...amina });
      const slow = createApiClient().GET("/api/v1/pos/orders");
      setOperationalSession(baraka);
      await slow;
      expect(ended).not.toHaveBeenCalled();
      expect(getOperationalSession()).toBe(baraka);
    } finally {
      stop();
    }
  });

  it("a 401 whose body is not Yetu's problem JSON passes no words on", async () => {
    const amina = fromYetu("amina");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>502 Bad Gateway from the edge</html>", { status: 401, headers: { "Content-Type": "text/html" } })));
    const ended = vi.fn();
    const stop = onSignInEnded(ended);
    try {
      setOperationalSession(amina);
      await createApiClient().GET("/api/v1/pos/orders");
      expect(ended).toHaveBeenCalledWith({ kind: "refused", problem: null }, amina);
    } finally {
      stop();
    }
  });

  it("a print request's 401 whose body is not Yetu's problem JSON passes no words on either", async () => {
    const amina = fromYetu("amina");
    vi.stubGlobal("fetch", vi.fn(async () => new Response('"not a problem"', { status: 401, headers: { "Content-Type": "text/plain" } })));
    const ended = vi.fn();
    const stop = onSignInEnded(ended);
    try {
      setOperationalSession(amina);
      const { listPrintJobs } = await import("./printJobs");
      await listPrintJobs().catch(() => undefined);
      expect(ended).toHaveBeenCalledWith({ kind: "refused", problem: null }, amina);
    } finally {
      stop();
    }
  });

  it("every 401 says whose session died, the till's now or an earlier one", async () => {
    const amina = fromYetu("amina");
    const baraka = fromYetu("baraka");
    vi.stubGlobal("fetch", yetu(new Set([baraka.token])));
    const dead = vi.fn();
    const stop = onSessionTokenRefused(dead);
    try {
      setOperationalSession(amina);
      const slow = createApiClient().GET("/api/v1/pos/orders");
      setOperationalSession(baraka);
      await slow;
      expect(dead).toHaveBeenCalledWith(amina);
      expect(getOperationalSession()).toBe(baraka);
    } finally {
      stop();
    }
  });

  it("requests held for a sign-in that moves to offline cash are dropped, saying so", async () => {
    const send = yetu(new Set());
    vi.stubGlobal("fetch", send);
    beginPendingSignIn({ ...PENDING });
    const asked = createApiClient().GET("/api/v1/pos/orders").then(() => "sent", (error: unknown) => error);
    moveToOfflineCash({ ...PENDING, mode: "offline-cash", tenantId: "offline-local" });
    const dropped = await asked;
    expect(dropped).toBeInstanceOf(HeldRequestDroppedError);
    expect((dropped as Error).message).toBe(HELD_REQUEST_WORDS.offline);
    expect(send).not.toHaveBeenCalled();
    // Another person's sign-in ending is not "taking cash offline" for them.
    beginPendingSignIn({ ...PENDING, staffId: "baraka" });
    const theirs = createApiClient().GET("/api/v1/pos/orders").then(() => "sent", (error: unknown) => error);
    moveToOfflineCash({ ...PENDING, mode: "offline-cash" });
    expect(((await theirs) as Error).message).toBe(HELD_REQUEST_WORDS.signedOut);
  });

  it("a 304 is an answer, not a refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 304, headers: { ETag: '"menu-1"' } })));
    const result = await createApiClient().GET("/api/v1/pos/catalog", { headers: { "If-None-Match": '"menu-1"' } });
    expect(result.response.status).toBe(304);
    expect(result.error).toBeUndefined();
    expect(result.data).toBeUndefined();
  });
});
