import { describe, expect, it, vi } from "vitest";
import { createNativeSignInKit, fetchSignInKit, mapSignInCheck, type NativeSignInCheck } from "./signInKit";

const staff = { staffId: "staff-1", displayName: "Amina Hassan", roleCode: "POS_CASHIER", permissions: ["pos.order.create"] };
const terminal = { mode: "BAR", prepStations: [], propertyName: "Casanova", outletName: "Bar", terminalName: "Main till", capabilities: {} };

describe("the sign-in kit boundary", () => {
  it("maps each native answer to its typed result", () => {
    const cases: Array<[NativeSignInCheck, unknown]> = [
      [{ state: "OK", staff, terminal }, { kind: "ok", staff, terminal }],
      [{ state: "WRONG", attemptsLeft: 3 }, { kind: "wrong", attemptsLeft: 3 }],
      [{ state: "LOCKED", untilMs: 99 }, { kind: "locked", untilMs: 99 }],
      [{ state: "NO_COPY" }, { kind: "no-copy" }],
      [{ state: "UNKNOWN" }, { kind: "unknown" }],
    ];
    for (const [native, typed] of cases) expect(mapSignInCheck(native)).toEqual(typed);
  });

  it("refuses an answer it does not know instead of guessing", () => {
    expect(() => mapSignInCheck({ state: "SOMETHING_NEW" } as unknown as NativeSignInCheck)).toThrow();
  });

  it("sends the kit, the PIN and the clear through the right native commands", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "verify_sign_in_pin") return { state: "WRONG", attemptsLeft: 4 };
      if (command === "install_sign_in_kit") return { terminalId: "t-1", issuedAtMs: 5, expiresAtMs: 99, staffCount: 2 };
      return undefined;
    });
    const store = createNativeSignInKit(invoke);
    await expect(store.install({ signedKit: "k", signature: "s", keyId: "id" })).resolves.toEqual({
      kind: "installed",
      summary: { terminalId: "t-1", issuedAtMs: 5, expiresAtMs: 99, staffCount: 2 },
    });
    await expect(store.verify("staff-1", "0000")).resolves.toEqual({ kind: "wrong", attemptsLeft: 4 });
    await store.clear();
    expect(invoke).toHaveBeenCalledWith("install_sign_in_kit", { signedKit: "k", signature: "s", keyId: "id" });
    expect(invoke).toHaveBeenCalledWith("verify_sign_in_pin", { staffId: "staff-1", pin: "0000" });
    expect(invoke).toHaveBeenCalledWith("clear_sign_in_kit");
  });

  it("says why a kit was refused: old, or refused for another reason", async () => {
    const refuseWith = (kind: string) =>
      createNativeSignInKit(async () => {
        throw kind;
      }).install({ signedKit: "k", signature: "s", keyId: "id" });
    await expect(refuseWith("KIT_ROLLBACK")).resolves.toEqual({ kind: "rollback" });
    await expect(refuseWith("INVALID_AUTHORIZATION")).resolves.toEqual({
      kind: "refused",
      reason: "INVALID_AUTHORIZATION",
    });
    await expect(refuseWith("AUTHORIZATION_ROLLBACK")).resolves.toEqual({
      kind: "refused",
      reason: "AUTHORIZATION_ROLLBACK",
    });
  });

  it("lets a failure of the store itself reach the caller", async () => {
    const store = createNativeSignInKit(async () => {
      throw "DISK_FULL";
    });
    await expect(store.install({ signedKit: "k", signature: "s", keyId: "id" })).rejects.toBe("DISK_FULL");
  });

  const request = { baseUrl: "https://yetu.example", terminalId: "t-1", deviceCredential: "cred" };
  const refusal = (code: string | null) =>
    new Response(code ? JSON.stringify({ status: 401, code }) : "", { status: 401, headers: { "Content-Type": "application/problem+json" } });
  const kitAnswer = () => new Response(JSON.stringify({ signedKit: "k", signature: "s", keyId: "id" }));

  it("proves the device key with a fresh signed challenge before every fetch, and sends the kit's own nonce beside it", async () => {
    const order: string[] = [];
    const invoke = vi.fn(async () => {
      order.push("nonce");
      return "nonce-from-the-till";
    });
    const store = createNativeSignInKit(invoke);
    let challenges = 0;
    const prove = vi.fn(async () => {
      challenges += 1;
      order.push("challenge");
      return { challengeId: `challenge-${challenges}`, signature: `signed-${challenges}` };
    });
    const send = vi.fn(async (_url: string, _init: RequestInit) => {
      order.push("kit");
      return kitAnswer();
    });
    for (let i = 0; i < 2; i += 1) {
      await expect(fetchSignInKit(store, request, send, prove)).resolves.toEqual({
        kind: "kit",
        kit: { signedKit: "k", signature: "s", keyId: "id" },
      });
    }
    expect(invoke).toHaveBeenCalledWith("new_sign_in_kit_nonce");
    expect(order).toEqual(["challenge", "nonce", "kit", "challenge", "nonce", "kit"]);
    expect(send).toHaveBeenCalledWith("https://yetu.example/api/v1/pos/device/sign-in-kit", expect.objectContaining({ method: "POST" }));
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([
      { terminalId: "t-1", deviceCredential: "cred", nonce: "nonce-from-the-till", challengeId: "challenge-1", signature: "signed-1" },
      { terminalId: "t-1", deviceCredential: "cred", nonce: "nonce-from-the-till", challengeId: "challenge-2", signature: "signed-2" },
    ]);
  });

  it("a refused challenge is tried once more with a new one; refused again, the fetch fails and nothing is cleared", async () => {
    const store = { newNonce: async () => "n" };
    const prove = vi.fn(async () => ({ challengeId: `c-${prove.mock.calls.length}`, signature: "s" }));
    const once = vi.fn().mockResolvedValueOnce(refusal("POS_CHALLENGE_INVALID")).mockResolvedValueOnce(kitAnswer());
    await expect(fetchSignInKit(store, request, once, prove)).resolves.toMatchObject({ kind: "kit" });
    expect(prove).toHaveBeenCalledTimes(2);
    expect(once).toHaveBeenCalledTimes(2);

    prove.mockClear();
    const always = vi.fn(async () => refusal("POS_CHALLENGE_INVALID"));
    await expect(fetchSignInKit(store, request, always, prove)).rejects.toThrow(/POS_CHALLENGE_INVALID/);
    expect(always).toHaveBeenCalledTimes(2);
  });

  it("only Yetu saying the till is not its own is 'not paired': on the kit route, or when it gives no challenge", async () => {
    const store = { newNonce: async () => "n" };
    const prove = vi.fn(async () => ({ challengeId: "c", signature: "s" }));
    const device = vi.fn(async () => refusal("POS_DEVICE_UNAUTHORIZED"));
    await expect(fetchSignInKit(store, request, device, prove)).resolves.toEqual({ kind: "not-paired" });
    expect(device).toHaveBeenCalledTimes(1);

    const never = vi.fn(async () => kitAnswer());
    await expect(fetchSignInKit(store, request, never, async () => null)).resolves.toEqual({ kind: "not-paired" });
    expect(never).not.toHaveBeenCalled();
  });

  it("any other refusal or failure throws, so the till keeps the kit it has", async () => {
    const store = { newNonce: async () => "n" };
    const prove = async () => ({ challengeId: "c", signature: "s" });
    await expect(fetchSignInKit(store, request, async () => refusal(null), prove)).rejects.toThrow();
    await expect(fetchSignInKit(store, request, async () => refusal("SOMETHING_ELSE"), prove)).rejects.toThrow();
    await expect(fetchSignInKit(store, request, async () => new Response("", { status: 503 }), prove)).rejects.toThrow();
    await expect(fetchSignInKit(store, request, async () => new Response(JSON.stringify({ signature: "s" })), prove)).rejects.toThrow();
  });
});
