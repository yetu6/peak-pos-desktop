import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { ROSTER_REFRESH_SECONDS } from "../access/accessSettings";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { generateDeviceKeyPair } from "../lib/deviceCrypto";
import {
  clearOperationalSession,
  getOperationalSession,
  setOperationalSession,
  type OperationalSession,
} from "../lib/operationalSession";
import type { SecretStore } from "../lib/deviceIdentity";
import type { OfflineAuthority } from "../lib/offlineAuthorization";
import type { LocalPosCore } from "../lib/localPosCore";
import { useCatalog } from "../hooks/usePosData";
import { DeviceSessionProvider, useDeviceSession } from "./DeviceSessionProvider";

function memoryStore(initial?: string): SecretStore {
  let value = initial ?? null;
  return {
    async load() {
      return value;
    },
    async save(next: string) {
      value = next;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function Probe() {
  const {
    shell,
    identity,
    session,
    unlock,
    switchStaff,
    phase,
    error,
    roster,
    startPairing,
    continueAfterApproval,
    resetPairing,
    offlineEligibility,
    signInHeldUntil,
  } = useDeviceSession();
  return (
    <div>
      <div data-testid="shell">{shell}</div>
      <div data-testid="phase">{phase}</div>
      <div data-testid="device">{identity?.deviceCode ?? ""}</div>
      <div data-testid="approved">{identity?.approved ? "yes" : "no"}</div>
      <div data-testid="ops">{session?.token ?? ""}</div>
      <div data-testid="tenant">{session?.tenantId ?? ""}</div>
      <div data-testid="property">{session?.propertyId ?? ""}</div>
      <div data-testid="outlet">{session?.outletId ?? ""}</div>
      <div data-testid="error">{error ?? ""}</div>
      <div data-testid="offline-eligibility">{offlineEligibility?.state ?? ""}</div>
      <div data-testid="held-until">{signInHeldUntil ?? ""}</div>
      <div data-testid="roster">{roster.map((entry) => entry.fullName).join(",")}</div>
      <div data-testid="pairing-code">{identity?.pairing?.pairingCode ?? ""}</div>
      <button data-testid="unlock" onClick={() => void unlock("0007", "418205")}>
        Unlock
      </button>
      <button data-testid="switch" onClick={() => switchStaff()}>
        Switch
      </button>
      <button data-testid="check-pairing" onClick={() => void continueAfterApproval()}>
        Check pairing
      </button>
      <button data-testid="reset-pairing" onClick={() => void resetPairing()}>
        Reset pairing
      </button>
      <button data-testid="start-pairing" onClick={() => void startPairing()}>
        Start pairing
      </button>
    </div>
  );
}

function renderSession(
  store: SecretStore,
  applyOpsToken = async (_token: string) => undefined,
  offlineAuthority?: OfflineAuthority,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <DeviceSessionProvider
        store={store}
        baseUrl="http://peak.test"
        applyOpsToken={applyOpsToken}
        offlineAuthority={offlineAuthority}
      >
        <Probe />
      </DeviceSessionProvider>
    </QueryClientProvider>,
  );
}

describe("DeviceSessionProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearOperationalSession();
    localStorage.clear();
  });

  it("retains server tenant context, bootstraps real routes, and clears everything on logout", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({
        ...keys,
        deviceCode: "dev_abc",
        terminalId: "11111111-1111-1111-1111-111111111111",
        deviceCredential: "device-secret",
        approved: true,
        terminalName: "Bar 1",
      }),
    );
    localStorage.setItem("peak-pos-session-p1-o1", "till-1");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pos/device/challenges")) {
        return jsonResponse({
          challengeId: "11111111-1111-1111-1111-111111111111",
          nonce: btoa("n".repeat(32)),
          expiresAt: "2099-01-01T00:00:00Z",
          staff: [],
        });
      }
      if (url.endsWith("/pos/sessions")) return jsonResponse({
        token: `ops_live${"x".repeat(40)}`,
        expiresAt: "2099-01-01T00:00:00Z",
        assurance: "RESTRICTED",
        terminalId: "d1",
        propertyId: "p1",
        tenantId: "t1",
        staffId: "u1",
        outletId: "o1",
        mode: "cashier",
        terminalName: "Bar 1",
      });
      if (url.endsWith("/pos/catalog")) {
        return jsonResponse({ outletId: "o1", outletName: "Bar 1", products: [] });
      }
      if (url.endsWith("/pos/orders?active=true")) return jsonResponse([]);
      if (url.endsWith("/pos/device/roster/events")) return jsonResponse({ code: "REALTIME_UNAVAILABLE" }, 503);
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const applyOpsToken = vi.fn(async () => undefined);

    renderSession(store, applyOpsToken);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");

    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() =>
      expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"),
    );
    expect(screen.getByTestId("ops")).toHaveTextContent("ops_live");
    expect(screen.getByTestId("tenant")).toHaveTextContent("t1");
    expect(screen.getByTestId("property")).toHaveTextContent("p1");
    expect(screen.getByTestId("outlet")).toHaveTextContent("o1");
    expect(getOperationalSession()?.token).toContain("ops_live");
    expect(getOperationalSession()?.tenantId).toBe("t1");
    expect(
      fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => !url.includes("/heartbeat") && !url.includes("/roster/events")),
    ).toEqual([
      // The lock screen's challenge (with its names) is the one the sign-in signs: one round trip (Plan C).
      "http://peak.test/api/v1/pos/device/challenges",
      "http://peak.test/api/v1/pos/sessions",
      "http://peak.test/api/v1/pos/catalog",
    ]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/heartbeat"))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("onboarding"))).toBe(false);

    await userEvent.click(screen.getByTestId("switch"));
    await waitFor(() =>
      expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED"),
    );
    expect(screen.getByTestId("device")).toHaveTextContent("dev_abc");
    expect(screen.getByTestId("ops")).toHaveTextContent("");
    expect(getOperationalSession()).toBeNull();
    expect(applyOpsToken).toHaveBeenLastCalledWith("");
    expect(localStorage.getItem("peak-pos-session-p1-o1")).toBe("till-1");
  });

  // F-252: the till said "This till"; Yetu now names the hotel, the outlet and the till.
  it("keeps the names Yetu gives, from the lock screen and from each sign-in", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({ ...keys, deviceCode: "dev_abc", terminalId: "terminal-1", deviceCredential: "device-secret", approved: true, terminalName: "Bar 1" }),
    );
    let names = { propertyName: "Bahari QA Hotel", outletName: "Restaurant", terminalName: "Main till" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pos/device/challenges")) {
        return jsonResponse({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [], ...names });
      }
      if (url.endsWith("/pos/sessions")) {
        // Yetu's session names this till itself (the till keeps names only from its own sessions).
        return jsonResponse({ token: `ops_live${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", assurance: "RESTRICTED", terminalId: "terminal-1", propertyId: "p1", tenantId: "t1", staffId: "u1", outletId: "o1", ...names });
      }
      if (url.endsWith("/pos/catalog")) return jsonResponse({ outletId: "o1", outletName: "Restaurant", products: [] });
      if (url.endsWith("/pos/orders?active=true")) return jsonResponse([]);
      if (url.includes("/heartbeat")) return jsonResponse({}, 204);
      throw new Error(`unexpected fetch: ${url}`);
    }));

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    // The lock screen's staff list brought the names: renamed from "Bar 1" in Yetu.
    await waitFor(async () => expect(JSON.parse((await store.load()) ?? "{}")).toMatchObject({
      terminalName: "Main till", propertyName: "Bahari QA Hotel", outletName: "Restaurant",
    }));

    names = { propertyName: "Bahari Beach Hotel", outletName: "Pool bar", terminalName: "Bar till" };
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"));
    expect(getOperationalSession()).toMatchObject({ propertyName: "Bahari Beach Hotel", outletName: "Pool bar", terminalName: "Bar till" });
    await waitFor(async () => expect(JSON.parse((await store.load()) ?? "{}")).toMatchObject({
      terminalName: "Bar till", propertyName: "Bahari Beach Hotel", outletName: "Pool bar",
    }));
  });

  it("a rename of the hotel, the outlet or the till alone reaches the lock screen", async () => {
    const before = { propertyName: "Bahari QA Hotel", outletName: "Restaurant", terminalName: "Main till" };
    for (const [field, renamed] of [["propertyName", "Bahari Beach Hotel"], ["outletName", "Pool bar"], ["terminalName", "Bar till"]] as const) {
      const keys = await generateDeviceKeyPair();
      const store = memoryStore(
        JSON.stringify({ ...keys, deviceCode: "dev_abc", terminalId: "terminal-1", deviceCredential: "device-secret", approved: true, ...before }),
      );
      const now = { ...before, [field]: renamed };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/pos/device/challenges")) {
          return jsonResponse({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [], ...now });
        }
        return jsonResponse({}, 404);
      }));
      const view = renderSession(store);
      expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
      await waitFor(async () => expect(JSON.parse((await store.load()) ?? "{}")).toMatchObject(now), { timeout: 3_000 });
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("clears a previous tenant before a rejected PIN", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({
      ...keys,
      terminalId: "terminal-1",
      deviceCredential: "device-secret",
      approved: true,
    }));
    const stale: OperationalSession = {
      token: "stale-token",
      expiresAt: "2099-01-01T00:00:00Z",
      tenantId: "stale-tenant",
      propertyId: "stale-property",
      outletId: "stale-outlet",
      terminalId: "stale-terminal",
      staffId: "stale-staff",
      assurance: "RESTRICTED",
    };
    setOperationalSession(stale);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/challenges")
      ? jsonResponse({ challengeId: "c1", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [] }, 201)
      : jsonResponse({}, 401)));

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/not accepted/i));
    expect(getOperationalSession()).toBeNull();
    expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
  });

  it("holds sign-in for as long as Yetu asks after too many attempts (429), without trying offline", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({ ...keys, terminalId: "terminal-1", deviceCredential: "device-secret", approved: true }));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/challenges")
      ? jsonResponse({ challengeId: "c1", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [] }, 201)
      : new Response(JSON.stringify({ status: 429, code: "RATE_LIMITED", detail: "Too many requests. Try again in 90 seconds." }), {
          status: 429,
          headers: { "Content-Type": "application/problem+json", "Retry-After": "90" },
        })));
    const authenticateStaff = vi.fn();
    const offline = { authenticateStaff, eligibilityStatus: vi.fn(), clearStaffSession: vi.fn(async () => undefined) } as unknown as OfflineAuthority;
    renderSession(store, async () => undefined, offline);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    const before = Date.now();
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent("Too many sign-in attempts. Wait before trying again."));
    const heldUntil = Number(screen.getByTestId("held-until").textContent);
    expect(heldUntil).toBeGreaterThanOrEqual(before + 90_000);
    expect(heldUntil).toBeLessThanOrEqual(Date.now() + 90_000);
    expect(authenticateStaff).not.toHaveBeenCalled();
    expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
  });

  it("stays locked and publishes no session when post-login bootstrap is unavailable", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({
      ...keys,
      terminalId: "terminal-1",
      deviceCredential: "device-secret",
      approved: true,
    }));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/challenges")) return jsonResponse({ challengeId: "c1", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [] }, 201);
      if (url.endsWith("/sessions")) return jsonResponse({ token: `ops_live${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", tenantId: "t1", propertyId: "p1", outletId: "o1", terminalId: "terminal-1", staffId: "u1", assurance: "RESTRICTED" }, 201);
      throw new TypeError("Failed to fetch");
    }));

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/reach Peak/i));
    expect(getOperationalSession()).toBeNull();
    expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
  });

  it("loads the staff roster on entering the locked phase, for the tap-to-select PIN screen", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({
        ...keys,
        deviceCode: "dev_abc",
        terminalId: "11111111-1111-1111-1111-111111111111",
        deviceCredential: "device-secret",
        approved: true,
        terminalName: "Bar 1",
      }),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/pos/device/challenges")) {
        return jsonResponse({
          challengeId: "11111111-1111-1111-1111-111111111111",
          nonce: btoa("n".repeat(32)),
          expiresAt: "2099-01-01T00:00:00Z",
          staff: [{ id: "00001", displayName: "Amina Hassan" }],
        });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Amina Hassan"));
  });

  // F-227: Baraka and Zawadi chose their PINs while the till sat on its
  // sign-in screen, and it never offered them.
  it("asks again for the names while it waits on the sign-in screen, and when its window comes back", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({
        ...keys,
        deviceCode: "dev_abc",
        terminalId: "11111111-1111-1111-1111-111111111111",
        deviceCredential: "device-secret",
        approved: true,
        terminalName: "Bar 1",
      }),
    );
    const staff = [{ id: "00001", displayName: "Amina Hassan" }];
    const challenges = vi.fn(async () =>
      jsonResponse({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [...staff] }),
    );
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/pos/device/challenges")) return challenges();
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
    // The sign-in screen's own refresh, caught so the test can make it come round.
    const realSetInterval = window.setInterval.bind(window);
    const refreshes: Array<() => void> = [];
    const intervals = vi.spyOn(window, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === ROSTER_REFRESH_SECONDS * 1000) {
        refreshes.push(fn);
        return 0;
      }
      return realSetInterval(fn, ms);
    }) as typeof window.setInterval);
    try {
      renderSession(store);
      await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Amina Hassan"));
      expect(refreshes.length).toBeGreaterThan(0);

      // Zawadi chooses her PIN at the desk; the refresh comes round.
      staff.push({ id: "00002", displayName: "Zawadi Said" });
      act(() => refreshes.at(-1)?.());
      await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Zawadi Said"));

      // Baraka too; the till's window is brought back to the front.
      staff.push({ id: "00003", displayName: "Baraka Mushi" });
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Baraka Mushi"));
    } finally {
      intervals.mockRestore();
    }
  });

  // Owner, 2026-10-25: a new waiter appears at the till "immediately real-time
  // ... not manually but auto", not at the next 30-second refresh.
  it("reads the names again as soon as Yetu says they changed, and keeps listening once someone signs in", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({ ...keys, deviceCode: "dev_abc", terminalId: "terminal-1", deviceCredential: "device-secret", approved: true, terminalName: "Bar 1" }),
    );
    const staff = [{ id: "00001", displayName: "Amina Hassan", needsSetup: false }];
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const streams: RequestInit[] = [];
    const challenges = vi.fn(async () =>
      jsonResponse({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [...staff] }),
    );
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/pos/device/challenges")) return challenges();
      if (url.endsWith("/pos/device/roster/events")) {
        streams.push(init ?? {});
        return new Response(new ReadableStream<Uint8Array>({ start: (c) => { streamController = c; } }), { status: 200 });
      }
      if (url.endsWith("/pos/sessions")) {
        return jsonResponse({ token: `ops_live${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", assurance: "RESTRICTED", terminalId: "terminal-1", propertyId: "p1", tenantId: "t1", staffId: "00001", outletId: "o1" });
      }
      if (url.endsWith("/pos/catalog")) return jsonResponse({ outletId: "o1", outletName: "Bar", products: [] });
      if (url.endsWith("/pos/orders?active=true")) return jsonResponse([]);
      if (url.includes("/heartbeat")) return jsonResponse({}, 204);
      throw new Error(`unexpected fetch: ${url}`);
    }));

    renderSession(store);
    await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Amina Hassan"));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(JSON.parse(String(streams[0].body))).toEqual({ terminalId: "terminal-1", deviceCredential: "device-secret" });
    const readsBefore = challenges.mock.calls.length;

    // A manager adds Neema in Yetu; the till hears it on its open line.
    staff.push({ id: "00002", displayName: "Neema Mollel", needsSetup: true });
    act(() => streamController.enqueue(new TextEncoder().encode("event: roster\ndata: {}\n\n")));
    await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Neema Mollel"));
    expect(challenges.mock.calls.length).toBe(readsBefore + 1);

    // Signed in: the line to Yetu stays open (Plan C: the sign-in kit follows the office at once),
    // and the names are kept current for the next person.
    expect(streams[0].signal?.aborted).toBe(false);
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"));
    expect(streams[0].signal?.aborted).toBe(false);
    expect(streams).toHaveLength(1);
    const readsSignedIn = challenges.mock.calls.length;
    staff.push({ id: "00003", displayName: "Grace Mushi", needsSetup: true });
    act(() => streamController.enqueue(new TextEncoder().encode("event: roster\ndata: {}\n\n")));
    await waitFor(() => expect(challenges.mock.calls.length).toBe(readsSignedIn + 1));

    // Locked again: still the same line.
    await userEvent.click(screen.getByTestId("switch"));
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED"));
    expect(streams).toHaveLength(1);
    expect(streams[0].signal?.aborted).toBe(false);
  });

  // 2026-10-20, Bahari's lock screen: the till coming to the front fires focus
  // and visibilitychange together, and each asked Yetu for a challenge (two
  // within 3 ms in the API log). One refresh is shared while it is with Yetu.
  it("asks Yetu once when the till comes to the front, not once per event", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({
        ...keys,
        deviceCode: "dev_abc",
        terminalId: "11111111-1111-1111-1111-111111111111",
        deviceCredential: "device-secret",
        approved: true,
        terminalName: "Bar 1",
      }),
    );
    const challenges = vi.fn(async () =>
      jsonResponse({
        challengeId: "11111111-1111-1111-1111-111111111111",
        nonce: btoa("n".repeat(32)),
        expiresAt: "2099-01-01T00:00:00Z",
        staff: [{ id: "00001", displayName: "Amina Hassan" }],
      }),
    );
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/pos/device/challenges")) return challenges();
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
    renderSession(store);
    await waitFor(() => expect(screen.getByTestId("roster")).toHaveTextContent("Amina Hassan"));
    await waitFor(() => expect(challenges).toHaveBeenCalledTimes(1));

    const toTheFront = () =>
      act(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
    toTheFront();
    await waitFor(() => expect(challenges).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(challenges).toHaveBeenCalledTimes(2);

    // Once that answer is in, the next time it comes to the front asks again.
    toTheFront();
    await waitFor(() => expect(challenges).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(challenges).toHaveBeenCalledTimes(3);
  });

  it("unpairs when Peak withholds a challenge from a till that was already trusted", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(
      JSON.stringify({
        ...keys,
        deviceCode: "dev_abc",
        approved: true,
        terminalName: "Bar 1",
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ title: "Unauthorized" }, 401)),
    );

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");

    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("unpaired"));
    expect(screen.getByTestId("shell")).toHaveTextContent("UNPAIRED");
    expect(screen.getByTestId("approved")).toHaveTextContent("no");
    expect(screen.getByTestId("ops")).toHaveTextContent("");
    expect(screen.getByTestId("error")).toHaveTextContent(
      "This register is no longer trusted. Pair it again.",
    );
    expect(getOperationalSession()).toBeNull();
    const saved = JSON.parse((await store.load()) ?? "{}") as {
      approved?: boolean;
      deviceCode?: string;
      privateKeyPkcs8?: string;
      publicKeySpki?: string;
    };
    expect(saved.approved).toBeFalsy();
    expect(saved.deviceCode).toBeUndefined();
    expect(saved.privateKeyPkcs8).toBe(keys.privateKeyPkcs8);
    expect(saved.publicKeySpki).toBe(keys.publicKeySpki);
  });

  it("keeps the shell locked and shows the certified prerequisite when online unlock loses network", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({
      ...keys,
      terminalId: "terminal-1",
      deviceCredential: "device-secret",
      approved: true,
    }));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const offlineAuthority: OfflineAuthority = {
      bindTerminal: vi.fn(),
      applyLifecycleEvent: vi.fn(),
      stageAuthorization: vi.fn(),
      clearStaffSession: vi.fn(async () => undefined),
      authenticateStaff: vi.fn(async () => ({ state: "NOT_ELIGIBLE" as const })),
      eligibilityStatus: vi.fn(async () => ({ state: "CATALOG_REQUIRED" as const })),
    };
    renderSession(store, undefined, offlineAuthority);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");

    await userEvent.click(screen.getByTestId("unlock"));

    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/certify.*catalog/i));
    expect(screen.getByTestId("phase")).toHaveTextContent("locked");
    expect(screen.getByTestId("offline-eligibility")).toHaveTextContent("CATALOG_REQUIRED");
    expect(getOperationalSession()).toBeNull();
  });

  it("enters an operational local session when the certified offline verifier authenticates", async () => {
    const keys=await generateDeviceKeyPair();
    const store=memoryStore(JSON.stringify({...keys,terminalId:"terminal-1",deviceCredential:"device-secret",approved:true,terminalName:"Bar 1"}));
    vi.stubGlobal("fetch",vi.fn(async()=>{throw new TypeError("Failed to fetch")}));
    const offlineAuthority:OfflineAuthority={
      bindTerminal:vi.fn(),applyLifecycleEvent:vi.fn(),stageAuthorization:vi.fn(),clearStaffSession:vi.fn(async()=>undefined),
      authenticateStaff:vi.fn(async()=>({state:"AUTHENTICATED" as const,staffId:"staff-1",displayName:"Cashier",shiftId:"shift-1",leaseId:"lease-1",expiresAtMs:Date.now()+60_000,terminalId:"terminal-1",propertyId:"property-1",outletId:"outlet-1",registerId:"register-1",permissions:["pos.order.create","pos.payment.record"]})),
      eligibilityStatus:vi.fn(async()=>({state:"ELIGIBLE" as const})),
    };
    renderSession(store,undefined,offlineAuthority);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(()=>expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"));
    expect(screen.getByTestId("property")).toHaveTextContent("property-1");
    expect(screen.getByTestId("outlet")).toHaveTextContent("outlet-1");
    expect(getOperationalSession()?.mode).toBe("offline-cash");
    expect(getOperationalSession()?.token).toBe("");
  });

  // The shell says UNPAIRED from the first moment ("bootstrapping" too), while
  // the till is still making its device key; a tap then finds no identity and
  // does nothing (the app shows its splash meanwhile). Tap once it can pair.
  async function readyToPair() {
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent(/^unpaired$/));
  }
  // Saving the pending proof and asking Yetu, with the whole suite running.
  const PAIRING_STARTS = { timeout: 5_000 };

  it("persists the pending proof and accepts only the terminal id approved by Peak", async () => {
    const store = memoryStore();
    const future = new Date(Date.now() + 120_000).toISOString();
    let approved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pos/pairing-requests")) {
        return jsonResponse({ pairingRequestId: "11111111-1111-4111-8111-111111111111", pairingCode: "23456-ABCDE", claimToken: "claim-token-with-at-least-thirty-two-characters", fingerprint: "sha256:device", expiresAt: future }, 201);
      }
      if (url.endsWith("/pos/pairing-requests/11111111-1111-4111-8111-111111111111")) {
        return jsonResponse(approved
          ? { status: "CONSUMED", terminalId: "22222222-2222-4222-8222-222222222222", expiresAt: future }
          : { status: "PENDING", expiresAt: future });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSession(store);
    expect(await screen.findByTestId("shell")).toHaveTextContent("UNPAIRED");
    await readyToPair();
    await userEvent.click(screen.getByTestId("start-pairing"));
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("waiting"), PAIRING_STARTS);
    expect(screen.getByTestId("pairing-code")).toHaveTextContent("23456-ABCDE");
    const pending = JSON.parse((await store.load()) ?? "{}") as { approved?: boolean; terminalId?: string; deviceCredential?: string; pairing?: { claimToken?: string } };
    expect(pending.approved).toBe(false);
    expect(pending.terminalId).toBeUndefined();
    expect(pending.deviceCredential?.length).toBeGreaterThanOrEqual(43);
    expect(pending.pairing?.claimToken).toBe("claim-token-with-at-least-thirty-two-characters");

    approved = true;
    await userEvent.click(screen.getByTestId("check-pairing"));
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("PAIRED_LOCKED"));
    const paired = JSON.parse((await store.load()) ?? "{}") as { approved?: boolean; terminalId?: string; pairing?: unknown };
    expect(paired.approved).toBe(true);
    expect(paired.terminalId).toBe("22222222-2222-4222-8222-222222222222");
    expect(paired.pairing).toBeUndefined();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/devices/"))).toBe(false);
  });

  it("resumes an unexpired pending request after restart without inventing authority", async () => {
    const keys = await generateDeviceKeyPair();
    const future = new Date(Date.now() + 120_000).toISOString();
    const store = memoryStore(JSON.stringify({ ...keys, approved: false, deviceCredential: "pending-device-credential", pairing: { pairingRequestId: "11111111-1111-4111-8111-111111111111", pairingCode: "23456-ABCDE", claimToken: "claim-token-with-at-least-thirty-two-characters", fingerprint: "sha256:device", expiresAt: future } }));
    const fetchMock = vi.fn(async () => jsonResponse({ status: "PENDING", expiresAt: future }));
    vi.stubGlobal("fetch", fetchMock);

    renderSession(store);
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("waiting"));
    expect(screen.getByTestId("approved")).toHaveTextContent("no");
    // The till asks after the request a moment after it shows "waiting".
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toEqual({ "X-Peak-Pairing-Token": "claim-token-with-at-least-thirty-two-characters" });
  });

  it("fails closed on rejection and requires a new pairing lifecycle", async () => {
    const store = memoryStore();
    const future = new Date(Date.now() + 120_000).toISOString();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/pos/pairing-requests")
      ? jsonResponse({ pairingRequestId: "11111111-1111-4111-8111-111111111111", pairingCode: "23456-ABCDE", claimToken: "claim-token-with-at-least-thirty-two-characters", fingerprint: "sha256:device", expiresAt: future }, 201)
      : jsonResponse({ status: "REJECTED", expiresAt: future }));
    vi.stubGlobal("fetch", fetchMock);

    renderSession(store);
    await screen.findByTestId("shell");
    await readyToPair();
    await userEvent.click(screen.getByTestId("start-pairing"));
    // "unpaired" is also where it starts: wait for the refusal itself, then the phase.
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/denied/i), PAIRING_STARTS);
    expect(screen.getByTestId("phase")).toHaveTextContent("unpaired");
    const saved = JSON.parse((await store.load()) ?? "{}") as Record<string, unknown>;
    expect(saved.approved).toBe(false);
    expect(saved.pairing).toBeUndefined();
    expect(saved.deviceCredential).toBeUndefined();
    expect(saved.terminalId).toBeUndefined();
  });

  it("clears an expired pending credential on restart", async () => {
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({ ...keys, approved: false, deviceCredential: "expired-credential", pairing: { pairingRequestId: "11111111-1111-4111-8111-111111111111", pairingCode: "23456-ABCDE", claimToken: "claim-token-with-at-least-thirty-two-characters", fingerprint: "sha256:device", expiresAt: "2020-01-01T00:00:00Z" } }));
    vi.stubGlobal("fetch", vi.fn());

    renderSession(store);
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("unpaired"));
    const saved = JSON.parse((await store.load()) ?? "{}") as Record<string, unknown>;
    expect(saved.pairing).toBeUndefined();
    expect(saved.deviceCredential).toBeUndefined();
  });

  it("keeps the same pending proof through a polling network failure and clears it on reset", async () => {
    const keys = await generateDeviceKeyPair();
    const future = new Date(Date.now() + 120_000).toISOString();
    const store = memoryStore(JSON.stringify({ ...keys, approved: false, deviceCredential: "pending-device-credential", pairing: { pairingRequestId: "11111111-1111-4111-8111-111111111111", pairingCode: "23456-ABCDE", claimToken: "claim-token-with-at-least-thirty-two-characters", fingerprint: "sha256:device", expiresAt: future } }));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));

    renderSession(store);
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/reach Peak/i));
    expect(screen.getByTestId("phase")).toHaveTextContent("waiting");
    let saved = JSON.parse((await store.load()) ?? "{}") as Record<string, unknown>;
    expect(saved.pairing).toBeDefined();
    expect(saved.deviceCredential).toBe("pending-device-credential");

    await userEvent.click(screen.getByTestId("reset-pairing"));
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("unpaired"));
    saved = JSON.parse((await store.load()) ?? "{}") as Record<string, unknown>;
    expect(saved.pairing).toBeUndefined();
    expect(saved.deviceCredential).toBeUndefined();
  });
});

// Owner, 2026-11-05: at Casanova the till was ready about 11 s after the PIN,
// because sign-in waited for the offline start-up (keys, lease, the local
// store, and a second PIN check on this computer) before the till opened, and
// the menu was read twice. The till opens once Yetu signs the person in and
// the menu is read; getting ready for offline finishes behind it.
describe("signing in at the till, quickly", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearOperationalSession();
    localStorage.clear();
  });

  // Real answers, with their type: the till's API client reads it.
  const answer = (body: unknown, status = 200) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const SESSION = {
    token: `ops_live${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", assurance: "RESTRICTED",
    terminalId: "d1", propertyId: "p1", tenantId: "t1", staffId: "u1", outletId: "o1", mode: "cashier", terminalName: "Bar 1",
  };

  async function pairedStore() {
    const keys = await generateDeviceKeyPair();
    return memoryStore(JSON.stringify({ ...keys, deviceCode: "dev_abc", terminalId: "11111111-1111-1111-1111-111111111111",
      deviceCredential: "device-secret", approved: true, terminalName: "Bar 1" }));
  }

  function tillAnswers(catalogReads: { count: number }) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pos/device/challenges")) {
        return answer({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z", staff: [] });
      }
      if (url.endsWith("/pos/sessions")) return answer(SESSION);
      if (url.endsWith("/pos/catalog")) {
        catalogReads.count += 1;
        return answer({ outletId: "o1", outletName: "Bar 1", products: [] });
      }
      if (url.endsWith("/pos/offline/bootstrap")) return answer({});
      if (url.endsWith("/pos/offline/catalog-acknowledge")) return answer({});
      if (url.includes("/heartbeat")) return answer({}, 204);
      if (url.endsWith("/pos/device/roster/events")) return answer({ code: "REALTIME_UNAVAILABLE" }, 503);
      throw new Error(`unexpected fetch: ${url}`);
    });
  }

  function offlineParts(keysArrive: Promise<void>) {
    const core = {
      retrySync: vi.fn(() => keysArrive),
      installBootstrap: vi.fn(async () => ({
        authorization: { state: "STAGED", hardExpiresAt: Date.now() + 60_000, staffCount: 1, catalogVersion: "v1", catalogDigest: "d", prerequisite: null },
        catalog: { state: "ACTIVE", snapshotId: "snap-1", version: "v1", digest: "d", productCount: 0 },
      })),
    } as unknown as LocalPosCore;
    const offline: OfflineAuthority = {
      bindTerminal: vi.fn(), applyLifecycleEvent: vi.fn(), stageAuthorization: vi.fn(),
      clearStaffSession: vi.fn(async () => undefined),
      authenticateStaff: vi.fn(async () => ({ state: "NOT_ELIGIBLE" as const })),
      eligibilityStatus: vi.fn(async () => ({ state: "ELIGIBLE" as const })),
    };
    return { core, offline };
  }

  function SellingScreen() {
    const { shell } = useDeviceSession();
    return shell === "OPERATIONAL" ? <MenuProbe /> : null;
  }
  function MenuProbe() {
    const { data } = useCatalog();
    return <div data-testid="menu">{data?.outletName ?? ""}</div>;
  }

  function renderTill(store: SecretStore, core: LocalPosCore, offline: OfflineAuthority) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <DeviceSessionProvider store={store} baseUrl="http://peak.test" applyOpsToken={async () => undefined}
          offlineAuthority={offline} localPosCore={core}>
          <Probe />
          <SellingScreen />
        </DeviceSessionProvider>
      </QueryClientProvider>,
    );
  }

  it("opens the till as soon as Yetu signs the person in; offline readiness finishes behind it", async () => {
    let keysArrive!: () => void;
    const { core, offline } = offlineParts(new Promise<void>((resolve) => { keysArrive = resolve; }));
    vi.stubGlobal("fetch", tillAnswers({ count: 0 }));
    renderTill(await pairedStore(), core, offline);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");

    await userEvent.click(screen.getByTestId("unlock"));
    // The offline keys haven't come yet, and the till is already open.
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"));
    expect(offline.authenticateStaff).not.toHaveBeenCalled();

    await act(async () => keysArrive());
    // Then the till gets ready for offline, with the person's own PIN.
    await waitFor(() => expect(offline.authenticateStaff).toHaveBeenCalledWith("u1", "418205"));
    await waitFor(() => expect(screen.getByTestId("offline-eligibility")).toHaveTextContent("ELIGIBLE"));
  });

  it("Switch while the offline PIN check is still running leaves nobody signed in offline", async () => {
    const { core, offline } = offlineParts(Promise.resolve());
    let checked!: () => void;
    offline.authenticateStaff = vi.fn(() => new Promise((resolve) => { checked = () => resolve({ state: "NOT_ELIGIBLE" as const }); })) as never;
    vi.stubGlobal("fetch", tillAnswers({ count: 0 }));
    renderTill(await pairedStore(), core, offline);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(offline.authenticateStaff).toHaveBeenCalled());
    await userEvent.click(screen.getByTestId("switch"));
    const clearedBySwitch = vi.mocked(offline.clearStaffSession).mock.calls.length;
    await act(async () => checked());
    await waitFor(() => expect(vi.mocked(offline.clearStaffSession).mock.calls.length).toBeGreaterThan(clearedBySwitch));
    expect(offline.eligibilityStatus).not.toHaveBeenCalled();
  });

  it("the menu read at sign-in is the one the till sells from: Yetu is asked for it once", async () => {
    const reads = { count: 0 };
    const { core, offline } = offlineParts(Promise.resolve());
    vi.stubGlobal("fetch", tillAnswers(reads));
    renderTill(await pairedStore(), core, offline);
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");

    await userEvent.click(screen.getByTestId("unlock"));
    await waitFor(() => expect(screen.getByTestId("menu")).toHaveTextContent("Bar 1"));
    await waitFor(() => expect(offline.authenticateStaff).toHaveBeenCalled());
    expect(reads.count).toBe(1);
  });
});

// Owner, 2026-11-07: a new PIN chosen at the lock screen on their own opens the
// till like any sign-in, and says the owner and General Manager were told.
describe("a new PIN at the lock screen", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearOperationalSession();
    localStorage.clear();
  });

  const answer = (body: unknown, status = 200) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const SESSION = {
    token: `ops_live${"x".repeat(40)}`, expiresAt: "2099-01-01T00:00:00Z", assurance: "RESTRICTED",
    terminalId: "d1", propertyId: "p1", tenantId: "t1", staffId: "u1", outletId: "o1", mode: "cashier", terminalName: "Bar 1",
  };

  function answers(reset: () => Response) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pos/device/challenges")) {
        return answer({ challengeId: "11111111-1111-1111-1111-111111111111", nonce: btoa("n".repeat(32)), expiresAt: "2099-01-01T00:00:00Z",
          staff: [{ id: "u1", displayName: "Neema Baa" }] });
      }
      if (url.endsWith("/pos/sessions/pin-reset")) return reset();
      if (url.endsWith("/pos/catalog")) return answer({ outletId: "o1", outletName: "Bar 1", products: [] });
      if (url.includes("/heartbeat")) return answer({}, 204);
      if (url.endsWith("/pos/device/roster/events")) return answer({ code: "REALTIME_UNAVAILABLE" }, 503);
      throw new Error(`unexpected fetch: ${url}`);
    });
  }

  function ResetProbe() {
    const { shell, resetPin, notice, error } = useDeviceSession();
    const [outcome, setOutcome] = useState("");
    return (
      <div>
        <div data-testid="shell">{shell}</div>
        <div data-testid="notice">{notice ?? ""}</div>
        <div data-testid="error">{error ?? ""}</div>
        <div data-testid="outcome">{outcome}</div>
        <button data-testid="reset" onClick={() => void resetPin("u1", "204815").then((o) => setOutcome(o ? JSON.stringify(o) : "none"))}>
          Reset
        </button>
      </div>
    );
  }

  async function render2(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("fetch", fetchMock);
    const keys = await generateDeviceKeyPair();
    const store = memoryStore(JSON.stringify({ ...keys, deviceCode: "dev_abc", terminalId: "11111111-1111-1111-1111-111111111111",
      deviceCredential: "device-secret", approved: true, terminalName: "Bar 1" }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DeviceSessionProvider store={store} baseUrl="http://peak.test" applyOpsToken={async () => undefined}>
          <ResetProbe />
        </DeviceSessionProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId("shell")).toHaveTextContent("PAIRED_LOCKED");
  }

  it("opens the till like any sign-in and says the owner and General Manager were told", async () => {
    await render2(answers(() => answer(SESSION, 201)));
    await userEvent.click(screen.getByTestId("reset"));
    await waitFor(() => expect(screen.getByTestId("shell")).toHaveTextContent("OPERATIONAL"));
    expect(screen.getByTestId("notice")).toHaveTextContent("Your new PIN is set. The owner and General Manager have been told.");
    expect(getOperationalSession()?.staffId).toBe("u1");
  });

  it("somebody who approves at the till is sent to the office in Yetu's words, and nobody is signed in", async () => {
    await render2(answers(() => answer({ status: 403, code: "POS_PIN_RESET_AT_OFFICE",
      detail: "Your PIN does more than sell at this till, so ask the owner or General Manager for a setup code: Reset PIN on the staff page." }, 403)));
    await userEvent.click(screen.getByTestId("reset"));
    await waitFor(() => expect(screen.getByTestId("outcome")).toHaveTextContent("reset-refused"));
    expect(screen.getByTestId("outcome")).toHaveTextContent("ask the owner or General Manager for a setup code");
    expect(getOperationalSession()).toBeNull();
  });

  it("without internet it says a new PIN needs it, and never tries offline", async () => {
    await render2(answers(() => {
      throw new TypeError("Failed to fetch");
    }));
    await userEvent.click(screen.getByTestId("reset"));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent("Setting a new PIN needs the internet."));
    expect(getOperationalSession()).toBeNull();
  });
});
