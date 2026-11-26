import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { generateDeviceKeyPair } from "../lib/deviceCrypto";
import { createApiClient } from "../lib/api";
import { clearOperationalSession, getOperationalSession, HeldRequestDroppedError } from "../lib/operationalSession";
import type { SecretStore } from "../lib/deviceIdentity";
import type { OfflineAuthority } from "../lib/offlineAuthorization";
import type { LocalPosCore } from "../lib/localPosCore";
import { humanDeviceError, StaffLoginRejectedError } from "../lib/deviceAuth";
import { useCatalog, useOwnOrdersOnly } from "../hooks/usePosData";
import { kitPinLockedWords, kitPinRejectedWords, SIGNED_OUT_PREFIX } from "../access/accessWords";
import { DeviceSessionProvider, useDeviceSession, type DeviceSessionValue } from "./DeviceSessionProvider";
import {
  createFakeYetu,
  DEVICE_CREDENTIAL,
  OUTLET_ID,
  PROPERTY_ID,
  TENANT_ID,
  TERMINAL_ID,
  type FakePerson,
} from "../../tests/fakes/fakeYetu";
import { createFakeSignInKit } from "../../tests/fakes/fakeSignInKit";

/**
 * Plan C (owner, 15 Nov: "a superfast microsecond sign-in"): the till checks
 * the PIN against its kit and opens at once on the menu it has; Yetu's session
 * is made behind it, every request waits for it, and a refusal signs the
 * person out with Yetu's words (Review Focus 1–5).
 */

const WAITER = ["pos.order.create", "pos.order.read", "pos.payment.record"];
const MANAGER = [...WAITER, "pos.order.read_all"];

const PEOPLE: FakePerson[] = [
  { staffId: "amina", displayName: "Amina Hassan", pin: "111111", roleCode: "WAITER", permissions: WAITER },
  { staffId: "baraka", displayName: "Baraka Mosha", pin: "222222", roleCode: "WAITER", permissions: WAITER },
  { staffId: "grace", displayName: "Grace Mushi", pin: "333333", roleCode: "GENERAL_MANAGER", permissions: MANAGER },
];

const seen: { device: DeviceSessionValue | null; yetu: ReturnType<typeof createFakeYetu> | null } = { device: null, yetu: null };

function device(): DeviceSessionValue {
  if (!seen.device) throw new Error("the till has not rendered");
  return seen.device;
}

function Probe() {
  const value = useDeviceSession();
  seen.device = value;
  return (
    <div>
      <div data-testid="phase">{value.phase}</div>
      <div data-testid="error">{value.error ?? ""}</div>
      <div data-testid="who">{value.session?.staffId ?? ""}</div>
      {value.phase === "ready" ? <SellingScreen /> : null}
    </div>
  );
}

function SellingScreen() {
  const { data } = useCatalog();
  const own = useOwnOrdersOnly();
  return (
    <div>
      <div data-testid="menu">{data?.outletName ?? ""}</div>
      <div data-testid="own-orders">{String(own)}</div>
    </div>
  );
}

function memoryStore(value: string): SecretStore {
  let saved: string | null = value;
  return {
    load: async () => saved,
    save: async (next) => {
      saved = next;
    },
  };
}

function offlineParts(): OfflineAuthority {
  return {
    bindTerminal: vi.fn(),
    applyLifecycleEvent: vi.fn(),
    stageAuthorization: vi.fn(),
    clearStaffSession: vi.fn(async () => undefined),
    authenticateStaff: vi.fn(async () => ({ state: "DENIED" as const })),
    eligibilityStatus: vi.fn(async () => ({ state: "CATALOG_REQUIRED" as const })),
  };
}

async function startTill(
  options: {
    people?: FakePerson[];
    placeKnown?: boolean;
    kitRoute?: "kit" | "old-yetu" | "no-signer";
    sessionLifeMs?: number;
    weakTags?: boolean;
    /** An older Yetu's kit, from before it named the till's place. */
    kitWithoutPlace?: boolean;
    /** The till's offline lease store, for the offline start-up after a sign-in. */
    core?: LocalPosCore;
  } = {},
) {
  const yetu = createFakeYetu((options.people ?? PEOPLE).map((person) => ({ ...person })), {
    sessionLifeMs: options.sessionLifeMs,
    weakTags: options.weakTags,
    kitWithoutPlace: options.kitWithoutPlace,
  });
  if (options.kitRoute) yetu.setKitRoute(options.kitRoute);
  seen.yetu = yetu;
  vi.stubGlobal("fetch", yetu.fetch);
  const kit = createFakeSignInKit(TERMINAL_ID);
  const offline = offlineParts();
  const keys = await generateDeviceKeyPair();
  // Yetu knows the till's device key from its pairing: every challenge it answers must be signed with it.
  await yetu.knowDeviceKey(keys.publicKeySpki);
  // A till that has signed somebody in before knows its place; one just updated may not.
  const place = options.placeKnown === false ? {} : { propertyId: PROPERTY_ID, outletId: OUTLET_ID, tenantId: TENANT_ID };
  const store = memoryStore(
    JSON.stringify({ ...keys, deviceCode: TERMINAL_ID, terminalId: TERMINAL_ID, deviceCredential: DEVICE_CREDENTIAL, approved: true, terminalName: "Main till", ...place }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <DeviceSessionProvider store={store} baseUrl="http://peak.test" applyOpsToken={async () => undefined} offlineAuthority={offline}
        localPosCore={options.core} signInKit={kit.store}>
        <Probe />
      </DeviceSessionProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
  // A till where Yetu gives kits has its kit before anyone types a PIN (fetched at its start).
  if (!options.kitRoute || options.kitRoute === "kit") await waitFor(() => expect(kit.hasKit()).toBe(true));
  return { yetu, kit, offline, queryClient, store };
}

async function signIn(staffId: string, pin: string) {
  await act(async () => {
    await device().unlock(staffId, pin);
  });
}

async function signedInWithYetu(staffId: string) {
  await waitFor(() => expect(getOperationalSession()?.token).toContain(`ops_${staffId}_`));
  await waitFor(() => expect(device().serverSessionPending).toBe(false));
}

function switchStaff() {
  act(() => device().switchStaff());
}

/** What the till has kept about itself (its identity record). */
async function storedIdentity(store: SecretStore): Promise<Record<string, unknown>> {
  return JSON.parse((await store.load()) ?? "{}") as Record<string, unknown>;
}

/** The till's offline lease check, saying yes for `staffId` as the native store does with a live lease. */
function leaseSaysYes(offline: OfflineAuthority, staffId: string) {
  offline.authenticateStaff = vi.fn(async () => ({
    state: "AUTHENTICATED" as const,
    staffId,
    displayName: staffId,
    shiftId: "shift-1",
    leaseId: "lease-1",
    expiresAtMs: Date.now() + 60 * 60 * 1000,
    terminalId: TERMINAL_ID,
    propertyId: PROPERTY_ID,
    outletId: OUTLET_ID,
    registerId: "register-1",
    permissions: WAITER,
  }));
  offline.eligibilityStatus = vi.fn(async () => ({ state: "ELIGIBLE" as const }));
}

/** Lets every promise already settled run on. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  // A test that failed part-way leaves requests held: they go on, so its sign-in finishes and the next test starts clean.
  seen.yetu?.releaseEverything();
  seen.yetu = null;
  vi.unstubAllGlobals();
  clearOperationalSession();
  localStorage.clear();
  seen.device = null;
});

describe("1. the sixth digit opens the till without waiting for the network", () => {
  it("opens on the kit's check, with the kit's permissions and names and the menu the till has; Yetu's session follows behind", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1"));
    switchStaff();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/challenges").length).toBeGreaterThan(1));
    const challengesBefore = yetu.calls("/api/v1/pos/device/challenges").length;

    const sessions = yetu.hold("/api/v1/pos/sessions");
    const menu = yetu.hold("/api/v1/pos/catalog");
    await signIn("baraka", "222222");

    // Open, though Yetu has answered neither the session nor the menu.
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(device().serverSessionPending).toBe(true);
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(getOperationalSession()?.token).toBe("");
    expect(getOperationalSession()?.permissions).toEqual(WAITER);
    expect(getOperationalSession()?.terminalName).toBe("Main till");
    expect(getOperationalSession()?.propertyId).toBe(PROPERTY_ID);
    expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1");
    // The session is being made behind it, in one round trip: the lock screen's challenge is used.
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    expect(yetu.calls("/api/v1/pos/device/challenges")).toHaveLength(challengesBefore);

    sessions.releaseAll();
    menu.releaseAll();
    await signedInWithYetu("baraka");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
  });

  it("a till that does not know its place yet opens at once for the first person, on the place the kit names", async () => {
    const { yetu, kit, store } = await startTill({ placeKnown: false });
    await waitFor(() => expect(kit.people()).toContain("amina"));
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(device().serverSessionPending).toBe(true);
    expect(getOperationalSession()).toMatchObject({ propertyId: PROPERTY_ID, outletId: OUTLET_ID, tenantId: TENANT_ID, token: "" });
    sessions.releaseAll();
    await signedInWithYetu("amina");
    await waitFor(async () => expect(await storedIdentity(store)).toMatchObject({ propertyId: PROPERTY_ID, outletId: OUTLET_ID }));
  });

  it("an older Yetu's kit that names no place, on a till that does not know it: Yetu first, once, then at once", async () => {
    const { yetu, kit } = await startTill({ placeKnown: false, kitWithoutPlace: true });
    await waitFor(() => expect(kit.people()).toContain("amina"));
    const sessions = yetu.hold("/api/v1/pos/sessions");
    let opened = false;
    const first = act(async () => {
      await device().unlock("amina", "111111");
      opened = true;
    });
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    expect(opened).toBe(false);
    sessions.releaseAll();
    await first;
    await signedInWithYetu("amina");
    switchStaff();

    const again = yetu.hold("/api/v1/pos/sessions");
    await signIn("baraka", "222222");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(device().serverSessionPending).toBe(true);
    again.releaseAll();
    await signedInWithYetu("baraka");
  });
});

describe("2. a request waits for the session", () => {
  it("a tap made before Yetu's answer waits for it, then goes with that person's token", async () => {
    const { yetu } = await startTill();
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("baraka", "222222");
    const asked = createApiClient().GET<{ askedBy: string }>("/api/v1/pos/orders");
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    await settle();
    expect(yetu.calls("/api/v1/pos/orders")).toHaveLength(0);

    sessions.releaseAll();
    const answer = await asked;
    expect(answer.data?.askedBy).toBe("baraka");
    expect(yetu.calls("/api/v1/pos/orders").map((request) => request.staffId)).toEqual(["baraka"]);
  });
});

describe("3. a refused sign-in signs the person out (Review Focus 1 and 5)", () => {
  it("removed in the office but still on the kit: opened, then signed out in Yetu's words; nothing tapped is sent, and the next kit drops them", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    yetu.remove("baraka");
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("baraka", "222222");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    const tapped = createApiClient().POST("/api/v1/pos/orders", { body: { serviceType: "BAR" } });
    const outcome = tapped.then(
      () => "sent",
      (error: unknown) => error,
    );
    await waitFor(() => expect(sessions.waiting()).toBe(1));

    sessions.releaseAll();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error").textContent).toMatch(new RegExp(`^${SIGNED_OUT_PREFIX}`));
    expect(await outcome).toBeInstanceOf(HeldRequestDroppedError);
    expect(yetu.calls("/api/v1/pos/orders")).toHaveLength(0);
    expect(getOperationalSession()).toBeNull();
    await waitFor(() => expect(kit.people()).not.toContain("baraka"));
  });

  it("a switch while Yetu is still answering: the first person's taps are dropped, a late answer for them never lands on the next person", async () => {
    const { yetu } = await startTill();
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    const aminaTap = createApiClient().GET("/api/v1/pos/orders").then(
      () => "sent",
      (error: unknown) => error,
    );
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    switchStaff();
    await signIn("baraka", "222222");
    const barakaTap = createApiClient().GET<{ askedBy: string }>("/api/v1/pos/orders");
    await waitFor(() => expect(sessions.waiting()).toBe(2));

    // Amina's session comes back first, after the switch: it is not put on Baraka's, nor shown as the till's.
    sessions.releaseAt(0);
    await settle();
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(getOperationalSession()?.token).toBe("");
    expect(device().session?.staffId).toBe("baraka");
    expect(device().serverSessionPending).toBe(true);
    sessions.releaseAll();

    expect((await barakaTap).data?.askedBy).toBe("baraka");
    expect(await aminaTap).toBeInstanceOf(HeldRequestDroppedError);
    expect(yetu.calls("/api/v1/pos/orders").map((request) => request.staffId)).toEqual(["baraka"]);
    await signedInWithYetu("baraka");
  });
});

describe("3b. answers that come after a switch", () => {
  it("a refusal for someone who has switched away signs nobody out: the next person stays, then is confirmed", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    const sessions = yetu.hold("/api/v1/pos/sessions");
    yetu.remove("amina");
    await signIn("amina", "111111");
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    switchStaff();
    await signIn("baraka", "222222");
    await waitFor(() => expect(sessions.waiting()).toBe(2));

    sessions.releaseAt(0);
    await waitFor(() => expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(1));
    await settle();
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(device().serverSessionPending).toBe(true);
    expect(screen.getByTestId("error")).toHaveTextContent("");

    sessions.releaseAll();
    await signedInWithYetu("baraka");
  });

  it("an answer for another place that comes after a switch never signs the next person out", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    switchStaff();
    await signIn("baraka", "222222");
    await waitFor(() => expect(sessions.waiting()).toBe(2));

    yetu.movePlace("prop-2", "outlet-2");
    sessions.releaseAt(0);
    await waitFor(() => expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(1));
    await settle();
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(device().serverSessionPending).toBe(true);

    yetu.movePlace(PROPERTY_ID, OUTLET_ID);
    sessions.releaseAll();
    await signedInWithYetu("baraka");
  });

  it("an answer for another place signs the person out, and no session from the old place is used again", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    // Moved in the office; this till's kit still names the old place, its next kit is slow to come, and the
    // answer names another till, so the new place is not even remembered here: only clearing the kept sessions
    // stops Amina's old one being used again.
    yetu.movePlace("prop-2", "outlet-2");
    yetu.answerForTerminal("another-till");
    const kits = yetu.hold("/api/v1/pos/device/sign-in-kit");
    await signIn("baraka", "222222");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error")).toHaveTextContent(`${SIGNED_OUT_PREFIX}this till now sells somewhere else.`);

    // Amina's session was for the old place: not used again, though the old kit still agrees with it.
    yetu.answerForTerminal(TERMINAL_ID);
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(true);
    sessions.releaseAll();
    kits.releaseAll();
  });

  it("after Yetu names a new place, that place is used over an older kit's until a newer kit comes", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    yetu.movePlace("prop-2", "outlet-2");
    const kits = yetu.hold("/api/v1/pos/device/sign-in-kit");
    await signIn("baraka", "222222");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error")).toHaveTextContent(`${SIGNED_OUT_PREFIX}this till now sells somewhere else.`);

    // The kit still says the old place; the till opens on the one Yetu just named, and Yetu agrees.
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(getOperationalSession()).toMatchObject({ propertyId: "prop-2", outletId: "outlet-2" });
    sessions.releaseAll();
    await signedInWithYetu("amina");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    kits.releaseAll();
    await waitFor(() => expect(kits.waiting()).toBe(0));
    await settle();

    // A kit asked for after that knows the place: from now on the kit's place wins again (here a further move).
    switchStaff();
    yetu.movePlace("prop-3", "outlet-3");
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));
    await settle();
    const again = yetu.hold("/api/v1/pos/sessions");
    await signIn("baraka", "222222");
    expect(getOperationalSession()).toMatchObject({ propertyId: "prop-3", outletId: "outlet-3" });
    again.releaseAll();
    await signedInWithYetu("baraka");
  });

  it("a kit Yetu worked out before it named the new place does not undo it", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    // A kit fetch is answered for the old place, and the answer is slow to arrive.
    const stale = yetu.holdAnswers("/api/v1/pos/device/sign-in-kit");
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(stale.waiting()).toBe(1));
    yetu.movePlace("prop-2", "outlet-2");
    await signIn("baraka", "222222");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    // The old kit's answer comes in after Yetu named the new place.
    stale.releaseAt(0);
    await settle();
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(getOperationalSession()).toMatchObject({ propertyId: "prop-2", outletId: "outlet-2" });
    sessions.releaseAll();
    stale.releaseAll();
    await signedInWithYetu("amina");
  });

  it("Yetu answering a sign-in with someone else's session signs the person out at once, and that session is never used", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    yetu.answerSignInAs("amina", "baraka");
    await signIn("amina", "111111");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error").textContent).toMatch(new RegExp(`^${SIGNED_OUT_PREFIX}`));
    expect(getOperationalSession()).toBeNull();
    expect(yetu.calls("/api/v1/pos/orders")).toHaveLength(0);
  });
});

describe("4. a stale kit (Review Focus 2 and 4)", () => {
  it("a new PIN from another till: the kit refuses it, Yetu accepts it, the till opens and fetches the kit again", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    yetu.changePin("baraka", "454545");
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;

    await signIn("baraka", "454545");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.token).toContain("ops_baraka_");
    expect(kit.verified.at(-1)).toEqual({ staffId: "baraka", result: "wrong" });
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));

    // With the new kit the new PIN is checked on the till.
    switchStaff();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    await signIn("baraka", "454545");
    expect(kit.verified.at(-1)).toEqual({ staffId: "baraka", result: "ok" });
  });

  it("the old PIN in a stale kit opens the till, and Yetu signs the person out at once", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    yetu.changePin("baraka", "454545");
    await signIn("baraka", "222222");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error").textContent).toMatch(new RegExp(`^${SIGNED_OUT_PREFIX}`));
  });

  it("a PIN wrong on the kit and at Yetu: Yetu's words, and Yetu's count goes up", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    await signIn("baraka", "909090");
    expect(screen.getByTestId("phase")).toHaveTextContent("locked");
    expect(screen.getByTestId("error")).toHaveTextContent(humanDeviceError(new StaffLoginRejectedError()));
    expect(yetu.person("baraka").failedAttempts).toBe(1);
    expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(1);
  });

  it("offline, a wrong PIN shows the till's own count and then its pause, and never tries the offline PIN check as well", async () => {
    const { yetu, kit, offline } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    yetu.goOffline();
    await signIn("baraka", "909090");
    expect(screen.getByTestId("phase")).toHaveTextContent("locked");
    expect(screen.getByTestId("error")).toHaveTextContent(kitPinRejectedWords(4));
    for (let i = 0; i < 3; i += 1) await signIn("baraka", "909090");
    expect(screen.getByTestId("error")).toHaveTextContent(kitPinRejectedWords(1));
    await signIn("baraka", "909090");
    const locked = kit.verified.at(-1);
    expect(locked?.result).toBe("locked");
    expect(screen.getByTestId("error")).toHaveTextContent(kitPinLockedWords(locked!.untilMs!, Date.now()));
    // Even the right PIN waits out the pause.
    await signIn("baraka", "222222");
    expect(screen.getByTestId("phase")).toHaveTextContent("locked");
    expect(offline.authenticateStaff).not.toHaveBeenCalled();
  });
});

describe("5. a 401 anywhere signs the person out (Review Focus 3)", () => {
  it("a 401 on any request while signed in signs the person out in words, and the kit is fetched again", async () => {
    const { yetu, kit } = await startTill();
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    yetu.remove("baraka");

    await act(async () => {
      await createApiClient().GET("/api/v1/pos/orders");
    });
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error").textContent).toMatch(new RegExp(`^${SIGNED_OUT_PREFIX}`));
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));
    await waitFor(() => expect(kit.people()).not.toContain("baraka"));
  });

  it("a revoked till: its people are signed out, the kit's 401 clears the kit, and it forgets where it sold", async () => {
    const { yetu, kit, store } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    yetu.revokeTill();
    await act(async () => {
      await createApiClient().GET("/api/v1/pos/orders");
    });
    await waitFor(() => expect(screen.getByTestId("phase")).not.toHaveTextContent("ready"));
    await waitFor(() => expect(kit.hasKit()).toBe(false));
    // Nobody is checked on the till any more; Yetu refuses its challenge before any PIN, and the till unpairs.
    await signIn("amina", "111111");
    expect(kit.verified.at(-1)).toEqual({ staffId: "amina", result: "unknown" });
    expect(getOperationalSession()).toBeNull();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("unpaired"));
    const stored = await storedIdentity(store);
    expect(stored.approved).toBeFalsy();
    expect([stored.propertyId, stored.outletId, stored.tenantId]).toEqual([undefined, undefined, undefined]);
  });

  it("a till revoked while its PIN screen holds a challenge: Yetu refuses the challenge before any PIN, and the till unpairs", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/challenges").length).toBeGreaterThan(0));
    // Revoked in the office; this till has not heard yet, so its kit and its lock screen's challenge are still here.
    yetu.revokeTill();
    await signIn("amina", "111111");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("unpaired"));
    expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(1);
    expect(yetu.person("amina").failedAttempts).toBe(0);
    expect(getOperationalSession()).toBeNull();
  });

  it("a 401 for an earlier person's request never signs out the person now at the till", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const slow = yetu.hold("/api/v1/pos/orders");
    const late = createApiClient().GET("/api/v1/pos/orders");
    await waitFor(() => expect(slow.waiting()).toBe(1));
    switchStaff();
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    yetu.remove("amina");
    slow.releaseAll();
    await act(async () => {
      await late;
    });
    await settle();
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.staffId).toBe("baraka");
    // Amina's session is dead: switching back to her makes a new one.
    switchStaff();
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(true);
    sessions.releaseAll();
  });

  it("the offline start-up's 401 signs the person out, like any request's", async () => {
    const core = {
      retrySync: vi.fn(async () => ({})),
      installBootstrap: vi.fn(async () => {
        throw new Error("never reached: Yetu refused");
      }),
    } as unknown as LocalPosCore;
    const { yetu } = await startTill({ core });
    const start = yetu.hold("/api/v1/pos/offline/bootstrap");
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    await waitFor(() => expect(start.waiting()).toBe(1));
    yetu.remove("baraka");
    start.releaseAll();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error").textContent).toMatch(new RegExp(`^${SIGNED_OUT_PREFIX}`));
  });

  it("the offline start-up is never asked for without Yetu's session", async () => {
    const core = { retrySync: vi.fn(async () => ({})), installBootstrap: vi.fn() } as unknown as LocalPosCore;
    const { yetu } = await startTill({ core });
    const sessions = yetu.hold("/api/v1/pos/sessions");
    const start = yetu.hold("/api/v1/pos/offline/bootstrap");
    await signIn("baraka", "222222");
    await act(async () => {
      await device().prepareOffline();
    });
    expect(start.waiting()).toBe(0);
    expect(core.retrySync).not.toHaveBeenCalled();
    sessions.releaseAll();
    start.releaseAll();
    await signedInWithYetu("baraka");
  });
});

describe("6. switching back reuses the session", () => {
  it("someone switching back is checked on the till and uses their own session: no new session, no wait", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const aminaToken = getOperationalSession()!.token;
    switchStaff();
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    switchStaff();
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    const sessionsBefore = yetu.calls("/api/v1/pos/sessions").length;

    await signIn("amina", "111111");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(device().serverSessionPending).toBe(false);
    expect(getOperationalSession()?.token).toBe(aminaToken);
    const asked = await createApiClient().GET<{ askedBy: string }>("/api/v1/pos/orders");
    expect(asked.data?.askedBy).toBe("amina");
    expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(sessionsBefore);
  });

  it("a kept session Yetu has ended is dropped on its 401: the next switch back makes a new one", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    // Her sessions end (say, a PIN reset to the same digits in the office).
    yetu.changePin("amina", "111111");
    await signIn("amina", "111111");
    await act(async () => {
      await createApiClient().GET("/api/v1/pos/orders");
    });
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    const sessionsBefore = yetu.calls("/api/v1/pos/sessions").length;

    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(sessionsBefore + 1);
  });

  it("a kept session close to its end is not used again: a new one is made", async () => {
    const { yetu } = await startTill({ sessionLifeMs: 30_000 });
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    const sessionsBefore = yetu.calls("/api/v1/pos/sessions").length;
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(true);
    expect(getOperationalSession()?.token).toBe("");
    sessions.releaseAll();
    await signedInWithYetu("amina");
    expect(yetu.calls("/api/v1/pos/sessions")).toHaveLength(sessionsBefore + 1);
  });
});

describe("6b. a kept session, only where it belongs and only while Yetu can be reached", () => {
  it("switched back with the line down: the kept session can't sell, so the person carries on with the offline lease", async () => {
    const { yetu, offline } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    leaseSaysYes(offline, "amina");
    yetu.goOffline();
    await signIn("amina", "111111");
    await waitFor(() => expect(getOperationalSession()?.mode).toBe("offline-cash"));
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(offline.authenticateStaff).toHaveBeenCalledTimes(1);
    expect(offline.authenticateStaff).toHaveBeenCalledWith("amina", "111111");
  });

  it("switched back with the line down and no offline lease for them: signed out, saying why", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    yetu.goOffline();
    await signIn("amina", "111111");
    await waitFor(() => expect(screen.getByTestId("phase")).toHaveTextContent("locked"));
    expect(screen.getByTestId("error")).toHaveTextContent("That staff number or offline PIN was not accepted.");
    expect(getOperationalSession()).toBeNull();
  });

  it("a kept session from before the till moved is not used for the new place", async () => {
    const { yetu, kit } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const before = getOperationalSession()!.token;
    switchStaff();
    yetu.movePlace("prop-2", "outlet-2");
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));
    await settle();
    expect(kit.people()).toContain("amina");

    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(true);
    expect(getOperationalSession()?.propertyId).toBe("prop-2");
    sessions.releaseAll();
    await signedInWithYetu("amina");
    expect(getOperationalSession()?.token).not.toBe(before);
  });

  it("the place of a session Yetu gave for another till is not remembered", async () => {
    const { yetu, kit, store } = await startTill({ placeKnown: false, kitWithoutPlace: true });
    await waitFor(() => expect(kit.people()).toContain("amina"));
    yetu.answerForTerminal("another-till");
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await settle();
    expect((await storedIdentity(store)).propertyId).toBeUndefined();
    switchStaff();
    yetu.answerForTerminal(TERMINAL_ID);
    await signIn("amina", "111111");
    // Still no place on the till or the kit: Yetu first again, a new session.
    await signedInWithYetu("amina");
    expect(getOperationalSession()?.terminalId).toBe(TERMINAL_ID);
    await waitFor(async () => expect((await storedIdentity(store)).propertyId).toBe(PROPERTY_ID));
  });

  it("a kept session whose till is not this one is not used again", async () => {
    const { yetu } = await startTill();
    yetu.answerForTerminal("another-till");
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    yetu.answerForTerminal(TERMINAL_ID);
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(true);
    sessions.releaseAll();
    await signedInWithYetu("amina");
  });
});

describe("6c. a kept session Yetu would have ended: 30 minutes unused", () => {
  const MINUTE = 60_000;
  /** Moves the till's clock (and Yetu's, which reads Date.now late) on by `ms`. */
  function later(ms: number) {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ms);
  }

  it("unused for 24 minutes: used again at once, and Yetu takes it", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const token = getOperationalSession()!.token;
    switchStaff();
    later(24 * MINUTE);
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(false);
    expect(getOperationalSession()?.token).toBe(token);
    expect((await createApiClient().GET<{ askedBy: string }>("/api/v1/pos/orders")).data?.askedBy).toBe("amina");
    expect(yetu.calls("/api/v1/pos/orders").at(-1)?.token).toBe(token);
  });

  it("unused for 26 minutes: the kit still opens the till at once, with a new session made behind it", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const token = getOperationalSession()!.token;
    switchStaff();
    later(26 * MINUTE);
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("amina", "111111");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(device().serverSessionPending).toBe(true);
    sessions.releaseAll();
    await signedInWithYetu("amina");
    expect(getOperationalSession()?.token).not.toBe(token);
  });

  it("every request with the session counts as a use", async () => {
    await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    const token = getOperationalSession()!.token;
    later(20 * MINUTE);
    await createApiClient().GET("/api/v1/pos/orders");
    switchStaff();
    vi.restoreAllMocks();
    later(40 * MINUTE);
    // 40 minutes since she signed in, 20 since her last request: still Yetu's.
    await signIn("amina", "111111");
    expect(device().serverSessionPending).toBe(false);
    expect(getOperationalSession()?.token).toBe(token);
  });
});

describe("6d. a kept session's online check, when the till changes hands meanwhile", () => {
  it("the line drops while Amina's check is out and Baraka signs in: her lease is never checked, he stays", async () => {
    const { yetu, offline } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    leaseSaysYes(offline, "amina");
    const shift = yetu.hold("/api/v1/pos/shifts/current");
    await signIn("amina", "111111");
    await waitFor(() => expect(shift.waiting()).toBe(1));
    switchStaff();
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    yetu.goOffline();
    shift.releaseAll();
    await settle();
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(offline.authenticateStaff).not.toHaveBeenCalled();
  });

  it("Baraka signs in while Amina's lease check is running: he stays, and the lease's user is cleared again", async () => {
    const { yetu, offline } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    switchStaff();
    leaseSaysYes(offline, "amina");
    const said = vi.mocked(offline.authenticateStaff).getMockImplementation()!;
    let leaseAnswers!: () => void;
    offline.authenticateStaff = vi.fn((staffId: string, pin: string) => new Promise((resolve) => {
      leaseAnswers = () => resolve(said(staffId, pin));
    })) as never;
    yetu.goOffline();
    await signIn("amina", "111111");
    await waitFor(() => expect(offline.authenticateStaff).toHaveBeenCalledTimes(1));
    yetu.goOffline(false);
    switchStaff();
    await signIn("baraka", "222222");
    await signedInWithYetu("baraka");
    const clearedBefore = vi.mocked(offline.clearStaffSession).mock.calls.length;
    await act(async () => leaseAnswers());
    await settle();
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.staffId).toBe("baraka");
    expect(getOperationalSession()?.mode).not.toBe("offline-cash");
    expect(vi.mocked(offline.clearStaffSession).mock.calls.length).toBeGreaterThan(clearedBefore);
  });

  it("a slow Yetu error on the check while the till gets ready for offline: the PIN is checked on the lease once", async () => {
    const core = {
      retrySync: vi.fn(async () => ({})),
      installBootstrap: vi.fn(async () => ({
        authorization: { state: "STAGED", hardExpiresAt: Date.now() + 60_000, staffCount: 1, catalogVersion: "v1", catalogDigest: "d", prerequisite: null },
        catalog: { state: "ACTIVE", snapshotId: "snap-1", version: "v1", digest: "d", productCount: 0 },
      })),
    } as unknown as LocalPosCore;
    const { yetu, offline } = await startTill({ core });
    yetu.giveOfflineStart();
    leaseSaysYes(offline, "amina");
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(offline.authenticateStaff).toHaveBeenCalledTimes(1));
    switchStaff();
    const checksBefore = vi.mocked(offline.authenticateStaff).mock.calls.length;
    const shift = yetu.hold("/api/v1/pos/shifts/current");
    yetu.answerWith("/api/v1/pos/shifts/current", 503);
    await signIn("amina", "111111");
    // Getting ready for offline checks the PIN on the lease; then Yetu's error comes back on the shift read.
    await waitFor(() => expect(vi.mocked(offline.authenticateStaff).mock.calls.length).toBe(checksBefore + 1));
    shift.releaseAll();
    await waitFor(() => expect(getOperationalSession()?.mode).toBe("offline-cash"));
    expect(vi.mocked(offline.authenticateStaff).mock.calls.length).toBe(checksBefore + 1);
  });
});

describe("6e. a kit request proves the device key", () => {
  it("each fetch first asks for a fresh device challenge and signs it with the till's key", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(1));
    const order = yetu.seen.map((request) => request.path);
    const kits = yetu.calls("/api/v1/pos/device/sign-in-kit");
    const ids = kits.map((request) => (request.body as { challengeId: string }).challengeId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const request of kits) {
      const body = request.body as { challengeId: string; signature: string; nonce: string };
      expect(body.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The challenge was asked for just before, and its nonce is not the kit's.
      const at = yetu.seen.indexOf(request);
      expect(order.slice(0, at)).toContain("/api/v1/pos/device/challenges");
    }
  });

  it("a kit signed with another key is never given: the till keeps what it has and clears nothing", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("amina"));
    const stranger = await generateDeviceKeyPair();
    await yetu.knowDeviceKey(stranger.publicKeySpki);
    yetu.remove("grace");
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBe(kitsBefore + 2));
    await settle();
    expect(kit.hasKit()).toBe(true);
    expect(kit.people()).toContain("grace");
  });

  it("a refused challenge is tried once more with a new one, and a kit refused twice is kept", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("grace"));
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    yetu.remove("grace");
    yetu.spoilKitChallenges(1);
    let before = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(kit.people()).not.toContain("grace"));
    expect(yetu.calls("/api/v1/pos/device/sign-in-kit")).toHaveLength(before + 2);

    yetu.remove("baraka");
    yetu.spoilKitChallenges(2);
    before = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit")).toHaveLength(before + 2));
    await settle();
    expect(kit.hasKit()).toBe(true);
    expect(kit.people()).toContain("baraka");
  });
});

describe("7. the kit stays current", () => {
  it("is fetched at the till's start and on each roster event, also while somebody is signed in", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toEqual(["amina", "baraka", "grace"]));
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    yetu.remove("grace");
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));
    await waitFor(() => expect(kit.people()).toEqual(["amina", "baraka"]));
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
  });

  it("a fetch that fails keeps the kit it had", async () => {
    const { yetu, kit } = await startTill();
    await waitFor(() => expect(kit.people()).toContain("baraka"));
    yetu.setKitRoute("broken");
    await waitFor(() => expect(yetu.openRosterStreams()).toBeGreaterThan(0));
    const kitsBefore = yetu.calls("/api/v1/pos/device/sign-in-kit").length;
    act(() => yetu.rosterChanged());
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(kitsBefore));
    await settle();
    expect(kit.people()).toContain("baraka");
    const sessions = yetu.hold("/api/v1/pos/sessions");
    await signIn("baraka", "222222");
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    sessions.releaseAll();
    await signedInWithYetu("baraka");
  });

  it.each([
    ["no copy of the PIN on the kit", "kit" as const, true],
    ["an old Yetu without the kit (404)", "old-yetu" as const, false],
    ["a Yetu that signs no kits (503)", "no-signer" as const, false],
  ])("%s: the till signs in with Yetu first, as before", async (_case, kitRoute, withoutCopy) => {
    const people = PEOPLE.map((person) => (withoutCopy && person.staffId === "baraka" ? { ...person, withoutCopy: true } : person));
    const { yetu, kit } = await startTill({ people, kitRoute });
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(0));
    const sessions = yetu.hold("/api/v1/pos/sessions");
    let opened = false;
    const attempt = act(async () => {
      await device().unlock("baraka", "222222");
      opened = true;
    });
    await waitFor(() => expect(sessions.waiting()).toBe(1));
    expect(opened).toBe(false);
    expect(screen.getByTestId("phase")).toHaveTextContent("locked");
    sessions.releaseAll();
    await attempt;
    expect(screen.getByTestId("phase")).toHaveTextContent("ready");
    expect(getOperationalSession()?.token).toContain("ops_baraka_");
    expect(kit.verified.at(-1)?.result).toBe(withoutCopy ? "no-copy" : "unknown");
  });

  it("offline without a copy on the kit, the till's offline PIN check is used as before", async () => {
    const { yetu, offline } = await startTill({ kitRoute: "old-yetu" });
    await waitFor(() => expect(yetu.calls("/api/v1/pos/device/sign-in-kit").length).toBeGreaterThan(0));
    yetu.goOffline();
    await signIn("baraka", "222222");
    expect(offline.authenticateStaff).toHaveBeenCalledWith("baraka", "222222");
  });
});

describe("8. the menu", () => {
  it("is kept across a switch and asked for again with its tag; a 304 keeps it, while orders, approvers and the shift are cleared", async () => {
    const { yetu, queryClient } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1"));
    const firstMenu = queryClient.getQueryData(["pos", "catalog", PROPERTY_ID, OUTLET_ID]);
    const [first] = yetu.calls("/api/v1/pos/catalog");
    queryClient.setQueryData(["pos", "orders", PROPERTY_ID, OUTLET_ID], [{ id: "amina-order" }]);
    queryClient.setQueryData(["pos", "approvers", PROPERTY_ID, OUTLET_ID], [{ staffId: "grace" }]);
    queryClient.setQueryData(["pos", "shift", "current", PROPERTY_ID, OUTLET_ID], { id: "shift-1" });

    switchStaff();
    expect(queryClient.getQueryData(["pos", "orders", PROPERTY_ID, OUTLET_ID])).toBeUndefined();
    expect(queryClient.getQueryData(["pos", "approvers", PROPERTY_ID, OUTLET_ID])).toBeUndefined();
    expect(queryClient.getQueryData(["pos", "shift", "current", PROPERTY_ID, OUTLET_ID])).toBeUndefined();
    expect(queryClient.getQueryData(["pos", "catalog", PROPERTY_ID, OUTLET_ID])).toBe(firstMenu);

    await signIn("baraka", "222222");
    expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1");
    await waitFor(() => expect(yetu.calls("/api/v1/pos/catalog").length).toBeGreaterThan(1));
    const again = yetu.calls("/api/v1/pos/catalog").at(-1)!;
    expect(first.ifNoneMatch).toBeNull();
    expect(again.ifNoneMatch).toBe('"menu-1-WAITER"');
    expect(again.staffId).toBe("baraka");
    await settle();
    expect(queryClient.getQueryData(["pos", "catalog", PROPERTY_ID, OUTLET_ID])).toBe(firstMenu);
  });

  // fbc-peak Task 3: behind Yetu's edge the tag is weak (encode zstd gzip). It goes back exactly as it came.
  it("sends a weak tag back exactly as Yetu gave it, W/ and quotes, and its 304 keeps the menu", async () => {
    const { yetu, queryClient } = await startTill({ weakTags: true });
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1"));
    const firstMenu = queryClient.getQueryData(["pos", "catalog", PROPERTY_ID, OUTLET_ID]);
    switchStaff();
    await signIn("baraka", "222222");
    await waitFor(() => expect(yetu.calls("/api/v1/pos/catalog").length).toBe(2));
    expect(yetu.calls("/api/v1/pos/catalog")[1].ifNoneMatch).toBe('W/"menu-1-WAITER"');
    await settle();
    expect(queryClient.getQueryData(["pos", "catalog", PROPERTY_ID, OUTLET_ID])).toBe(firstMenu);
  });

  it("never shows one role's 'only my orders' to another while the menu is asked for again", async () => {
    const { yetu } = await startTill();
    await signIn("amina", "111111");
    await signedInWithYetu("amina");
    await waitFor(() => expect(screen.getByTestId("own-orders")).toHaveTextContent("true"));
    switchStaff();
    const menu = yetu.hold("/api/v1/pos/catalog");
    await signIn("grace", "333333");
    // The waiter's menu is on screen; whether Grace sees only her orders comes from her own permissions meanwhile.
    expect(screen.getByTestId("menu")).toHaveTextContent("Bar menu 1");
    expect(screen.getByTestId("own-orders")).toHaveTextContent("false");
    menu.releaseAll();
    await waitFor(() => expect(yetu.calls("/api/v1/pos/catalog").at(-1)?.staffId).toBe("grace"));
    expect(screen.getByTestId("own-orders")).toHaveTextContent("false");
  });
});
