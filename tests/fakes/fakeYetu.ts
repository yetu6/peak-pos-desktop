/**
 * A Yetu for the till's sign-in tests that behaves like fbc-peak where the till
 * depends on it, and refuses as fbc-peak does:
 * - a device challenge is single-use and runs out (internal/pos/service.go BeginChallenge, PINLogin);
 * - POST /pos/sessions refuses a revoked till's challenge before it reads the PIN
 *   (pos_resolve_device_challenge finds no live terminal), checks the PIN, counts wrong
 *   ones and pauses a person at 5 (lockoutDuration), and refuses a removed person, all as 401;
 * - every /pos route needs a live session token (RequireSession): a removed person's,
 *   one ended by a new PIN (00159), or one unused for 30 minutes (pos_resolve_staff_session,
 *   00011) answers 401;
 * - a sign-in and a kit request prove the device key: the challenge nonce signed with the
 *   till's Ed25519 key (checked once the test names the till's public key);
 * - the sign-in kit (Plan C Task 2) lists the till's people with their till copy and
 *   names the till's place (an older Yetu's kit did not), needs the device credential
 *   (401 POS_DEVICE_UNAUTHORIZED once the till is revoked) and a fresh signed device
 *   challenge (401 POS_CHALLENGE_INVALID otherwise), and is 404 on an old Yetu or 503
 *   without a signer;
 * - the menu has an ETag for each role and answers If-None-Match with 304; behind
 *   Yetu's edge (zstd/gzip) the tag comes back weak, W/"…" (Task 3), and only that
 *   exact string matches.
 * The kit's PIN copy here is "fake-copy:<pin>": tests/fakes/fakeSignInKit.ts checks it.
 */

export const PROPERTY_ID = "prop-1";
export const OUTLET_ID = "outlet-1";
export const TENANT_ID = "tenant-1";
export const TERMINAL_ID = "11111111-1111-1111-1111-111111111111";
export const DEVICE_CREDENTIAL = "device-secret";
export const PLACE = { propertyName: "Casa Test", outletName: "Bar", terminalName: "Main till" };

const SESSION_LIFE_MS = 8 * 60 * 60 * 1000;
/** pos_resolve_staff_session refuses a session whose last_seen_at is older than this. */
const SESSION_IDLE_LIMIT_MS = 30 * 60 * 1000;
const CHALLENGE_LIFE_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const BASE_LOCKOUT_MS = 60_000;

export interface FakePerson {
  staffId: string;
  displayName: string;
  pin: string;
  roleCode: string;
  permissions: string[];
  removed?: boolean;
  failedAttempts?: number;
  lockedUntilMs?: number;
  /** Bumped on each new PIN: the kit's copyVersion. */
  pinVersion?: number;
  /** No till copy yet (a PIN set before 00162, not yet seen in plain since). */
  withoutCopy?: boolean;
}

export interface SeenRequest {
  method: string;
  path: string;
  /** Whose session token the request carried (null: none, or one Yetu doesn't know). */
  staffId: string | null;
  token: string | null;
  ifNoneMatch: string | null;
  body: unknown;
}

interface Held {
  path: string;
  waiting: Array<() => void>;
}

function answer(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function problem(status: number, code: string, title: string, detail: string): Response {
  return new Response(JSON.stringify({ status, code, title, detail }), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64Url(text: string): string {
  return btoa(unescape(encodeURIComponent(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createFakeYetu(
  people: FakePerson[],
  {
    // Read late, so a test that moves Date.now moves Yetu's clock too.
    now = () => Date.now(),
    sessionLifeMs = SESSION_LIFE_MS,
    weakTags = false,
    kitWithoutPlace = false,
  }: { now?: () => number; sessionLifeMs?: number; weakTags?: boolean; kitWithoutPlace?: boolean } = {},
) {
  const staff = new Map(people.map((person) => [person.staffId, { failedAttempts: 0, pinVersion: 1, ...person }]));
  const challenges = new Map<string, { expiresAtMs: number; used: boolean }>();
  const tokens = new Map<string, { staffId: string; ended: boolean; expiresAtMs: number; lastUsedMs: number }>();
  const challengeNonces = new Map<string, string>();
  let deviceKey: CryptoKey | null = null;
  let spoiledKitChallenges = 0;
  const answerStatus = new Map<string, number>();
  let offlineBootstrapOk = false;
  const seen: SeenRequest[] = [];
  const holds: Held[] = [];
  // Answers Yetu has already worked out, held on their way back (they say what was true when asked).
  const answerHolds: Held[] = [];
  const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  let offline = false;
  let revoked = false;
  let kitRoute: "kit" | "old-yetu" | "no-signer" | "broken" = "kit";
  let menuVersion = 1;
  let issued = 0;
  let sessionCount = 0;
  let lastIssuedAtMs = 0;
  let place = { propertyId: PROPERTY_ID, outletId: OUTLET_ID };
  // Faults a test asks for: Yetu names another terminal in its sessions, or answers a sign-in for someone else.
  let answerTerminalId = TERMINAL_ID;
  let answerAs: { asked: string; answered: string } | null = null;

  function holdFor(path: string): Held | undefined {
    return holds.find((held) => held.path === path);
  }

  function whoseToken(headers: Headers): { staffId: string | null; token: string | null; live: boolean } {
    const raw = headers.get("Authorization");
    const token = raw?.startsWith("Bearer ") ? raw.slice(7) : null;
    const record = token ? tokens.get(token) : undefined;
    const live = Boolean(
      record && !record.ended && record.expiresAtMs > now() && now() - record.lastUsedMs < SESSION_IDLE_LIMIT_MS && !revoked,
    );
    // Each request Yetu resolves counts as a use (last_seen_at = now()).
    if (live && record) record.lastUsedMs = now();
    return { staffId: record?.staffId ?? null, token, live };
  }

  /** The challenge is Yetu's, unused, in time, and its nonce is signed with this till's key. */
  async function challengeProven(challengeId: unknown, signature: unknown): Promise<boolean> {
    const challenge = typeof challengeId === "string" ? challenges.get(challengeId) : undefined;
    if (!challenge || challenge.used || challenge.expiresAtMs <= now()) return false;
    challenge.used = true;
    if (!deviceKey) return true;
    if (typeof signature !== "string" || !signature) return false;
    try {
      return await crypto.subtle.verify({ name: "Ed25519" }, deviceKey, fromBase64Url(signature), fromBase64Url(challengeNonces.get(challengeId as string)!));
    } catch {
      return false;
    }
  }

  function listed() {
    return [...staff.values()].filter((person) => !person.removed);
  }

  function kitPayload(nonce: string) {
    const issuedAtMs = Math.max(now(), lastIssuedAtMs + 1);
    lastIssuedAtMs = issuedAtMs;
    return {
      terminalId: TERMINAL_ID,
      identityEpoch: 1,
      nonce,
      serverTimeMs: now(),
      issuedAtMs,
      expiresAtMs: issuedAtMs + 24 * 60 * 60 * 1000,
      staff: listed().map((person) => ({
        staffId: person.staffId,
        displayName: person.displayName,
        needsSetup: false,
        tillCopyPhc: person.withoutCopy ? undefined : `fake-copy:${person.pin}`,
        copyVersion: person.withoutCopy ? undefined : `v${person.pinVersion}`,
        lockedUntilMs: person.lockedUntilMs && person.lockedUntilMs > now() ? person.lockedUntilMs : undefined,
        maxAttempts: MAX_ATTEMPTS,
        baseLockoutMs: BASE_LOCKOUT_MS,
        roleCode: person.roleCode,
        permissions: person.permissions,
      })),
      terminal: {
        mode: "POS",
        prepStations: [],
        ...PLACE,
        capabilities: ["CORE", "POS"],
        ...(kitWithoutPlace ? {} : { tenantId: TENANT_ID, ...place }),
      },
    };
  }

  async function signIn(body: { challengeId?: string; signature?: string; staffId?: string; pin?: string }): Promise<Response> {
    // A revoked till's challenge resolves to no live terminal: refused before any PIN is read.
    if (revoked || !(await challengeProven(body.challengeId, body.signature))) {
      return problem(401, "POS_CHALLENGE_INVALID", "POS authentication failed.", "Start a new device challenge and try again.");
    }
    const person = body.staffId ? staff.get(body.staffId) : undefined;
    const refused = () =>
      problem(401, "POS_PIN_UNAUTHORIZED", "POS authentication failed.", "Start a new device challenge and try again.");
    if (!person || person.removed || (person.lockedUntilMs && person.lockedUntilMs > now())) return refused();
    if (person.pin !== body.pin) {
      person.failedAttempts = (person.failedAttempts ?? 0) + 1;
      if (person.failedAttempts >= MAX_ATTEMPTS) person.lockedUntilMs = now() + BASE_LOCKOUT_MS;
      return refused();
    }
    person.failedAttempts = 0;
    sessionCount += 1;
    const signedIn = answerAs?.asked === person.staffId ? staff.get(answerAs.answered)! : person;
    const token = `ops_${signedIn.staffId}_${sessionCount}_${"x".repeat(32)}`;
    const expiresAtMs = now() + sessionLifeMs;
    tokens.set(token, { staffId: signedIn.staffId, ended: false, expiresAtMs, lastUsedMs: now() });
    return answer(
      {
        token,
        expiresAt: new Date(expiresAtMs).toISOString(),
        tenantId: TENANT_ID,
        ...place,
        terminalId: answerTerminalId,
        staffId: signedIn.staffId,
        assurance: "RESTRICTED",
        mode: "POS",
        ...PLACE,
        capabilities: ["CORE", "POS"],
        permissions: signedIn.permissions,
      },
      201,
    );
  }

  async function route(method: string, path: string, headers: Headers, body: any): Promise<Response> {
    const forced = answerStatus.get(path);
    if (forced) return problem(forced, "UNAVAILABLE", "Yetu is not answering", "Try again in a moment.");
    if (path === "/api/v1/pos/device/challenges") {
      if (revoked || body?.deviceCredential !== DEVICE_CREDENTIAL) return problem(401, "POS_DEVICE_UNAUTHORIZED", "Unauthorized", "Re-pair this terminal.");
      issued += 1;
      const challengeId = `challenge-${issued}`;
      challenges.set(challengeId, { expiresAtMs: now() + CHALLENGE_LIFE_MS, used: false });
      const nonce = base64Url(`nonce-${issued}-${"n".repeat(24)}`);
      challengeNonces.set(challengeId, nonce);
      return answer({
        challengeId,
        nonce,
        expiresAt: new Date(now() + CHALLENGE_LIFE_MS).toISOString(),
        staff: listed().map((person) => ({ id: person.staffId, displayName: person.displayName, needsSetup: false })),
        ...PLACE,
      });
    }
    if (path === "/api/v1/pos/sessions") return signIn(body ?? {});
    if (path === "/api/v1/pos/device/sign-in-kit") {
      if (kitRoute === "old-yetu") return new Response("404 page not found", { status: 404 });
      if (revoked || body?.deviceCredential !== DEVICE_CREDENTIAL) return problem(401, "POS_DEVICE_UNAUTHORIZED", "Unauthorized", "Re-pair this terminal.");
      if (kitRoute === "no-signer") return problem(503, "OFFLINE_SIGNER_MISSING", "Unavailable", "This server signs no offline authority.");
      if (kitRoute === "broken") return problem(500, "INTERNAL", "Something went wrong", "Try again.");
      if (typeof body?.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce)) return problem(400, "BAD_REQUEST", "Bad request", "Invalid nonce.");
      const proven = await challengeProven(body?.challengeId, body?.signature);
      if (!proven || spoiledKitChallenges > 0) {
        spoiledKitChallenges = Math.max(0, spoiledKitChallenges - 1);
        return problem(401, "POS_CHALLENGE_INVALID", "POS authentication failed.", "Start a new device challenge and try again.");
      }
      return answer({ signedKit: base64Url(JSON.stringify(kitPayload(body.nonce))), signature: "fake-signature", keyId: "key-1" });
    }
    if (path.endsWith("/heartbeat")) return new Response(null, { status: 204 });
    if (path === "/api/v1/pos/device/roster/events") {
      if (revoked) return problem(401, "POS_DEVICE_UNAUTHORIZED", "Unauthorized", "Re-pair this terminal.");
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => void streams.push(controller) }), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    // Everything else needs a live session (RequireSession).
    const who = whoseToken(headers);
    if (!who.live) {
      return problem(401, "POS_SESSION_UNAUTHORIZED", "Restricted POS session is missing or expired.", "Sign in again on the registered terminal.");
    }
    const person = staff.get(who.staffId!)!;
    if (path === "/api/v1/pos/catalog") {
      const tag = `${weakTags ? "W/" : ""}"menu-${menuVersion}-${person.roleCode}"`;
      if (headers.get("If-None-Match") === tag) return new Response(null, { status: 304, headers: { ETag: tag } });
      return answer(
        {
          outletId: place.outletId,
          outletName: `${PLACE.outletName} menu ${menuVersion}`,
          products: [],
          ownOrdersOnly: !person.permissions.includes("pos.order.read_all"),
        },
        200,
        { ETag: tag },
      );
    }
    if (path === "/api/v1/pos/offline/bootstrap") {
      if (offlineBootstrapOk) return answer({ authorization: {}, catalog: {} });
      return problem(409, "OFFLINE_SIGN_IN_REQUIRED", "No open shift", "Open a shift first.");
    }
    if (method === "GET") return answer({ items: [], askedBy: person.staffId });
    return answer({ ok: true, askedBy: person.staffId });
  }

  async function fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    if (offline) throw new TypeError("Failed to fetch");
    const held = holdFor(url.pathname);
    if (held) await new Promise<void>((release) => held.waiting.push(release));
    if (offline) throw new TypeError("Failed to fetch");
    const who = whoseToken(headers);
    seen.push({ method, path: url.pathname, staffId: who.staffId, token: who.token, ifNoneMatch: headers.get("If-None-Match"), body });
    const response = await route(method, url.pathname, headers, body);
    const late = answerHolds.find((held) => held.path === url.pathname);
    if (late) await new Promise<void>((release) => late.waiting.push(release));
    return response;
  }

  return {
    fetch,
    seen,
    /** Requests to `path` Yetu has answered or is answering. */
    calls: (path: string) => seen.filter((request) => request.path === path),
    person: (staffId: string) => staff.get(staffId)!,
    /** Holds every request to `path` until released, in the order they came. */
    hold(path: string) {
      const held: Held = { path, waiting: [] };
      holds.push(held);
      return {
        waiting: () => held.waiting.length,
        /** Lets the nth request still held through (0: the first). */
        releaseAt(index: number) {
          const [release] = held.waiting.splice(index, 1);
          release?.();
        },
        releaseAll() {
          holds.splice(holds.indexOf(held), 1);
          held.waiting.splice(0).forEach((release) => release());
        },
      };
    },
    /** Like hold, but Yetu answers first and the answer is held on its way back. */
    holdAnswers(path: string) {
      const held: Held = { path, waiting: [] };
      answerHolds.push(held);
      return {
        waiting: () => held.waiting.length,
        releaseAt(index: number) {
          const [release] = held.waiting.splice(index, 1);
          release?.();
        },
        releaseAll() {
          answerHolds.splice(answerHolds.indexOf(held), 1);
          held.waiting.splice(0).forEach((release) => release());
        },
      };
    },
    /** After a test: every request still held goes on, so nothing is left waiting for the next test. */
    releaseEverything() {
      holds.splice(0).forEach((held) => held.waiting.splice(0).forEach((release) => release()));
      answerHolds.splice(0).forEach((held) => held.waiting.splice(0).forEach((release) => release()));
    },
    /** Removed in the office: off the lists, their sessions end. */
    remove(staffId: string) {
      staff.get(staffId)!.removed = true;
      for (const record of tokens.values()) if (record.staffId === staffId) record.ended = true;
    },
    /** A new PIN on another till: their sessions end (00159), the copy changes. */
    changePin(staffId: string, pin: string) {
      const person = staff.get(staffId)!;
      person.pin = pin;
      person.pinVersion = (person.pinVersion ?? 1) + 1;
      for (const record of tokens.values()) if (record.staffId === staffId) record.ended = true;
    },
    revokeTill() {
      revoked = true;
    },
    /** The till's device key, as paired: from now on every challenge must be signed with it. */
    async knowDeviceKey(publicKeySpki: string) {
      deviceKey = await crypto.subtle.importKey("spki", fromBase64Url(publicKeySpki), { name: "Ed25519" }, false, ["verify"]);
    },
    /** A fault: the next `count` kit requests find their challenge spent. */
    spoilKitChallenges(count: number) {
      spoiledKitChallenges = count;
    },
    /** A fault: `path` answers `status` (a 503, say) until set back to 0. */
    answerWith(path: string, status: number) {
      if (status) answerStatus.set(path, status);
      else answerStatus.delete(path);
    },
    /** The offline start-up is given (a shift is open on the till). */
    giveOfflineStart(on = true) {
      offlineBootstrapOk = on;
    },
    /** The till now sells at another property and outlet: its sessions and its next kit say so. */
    movePlace(propertyId: string, outletId: string) {
      place = { propertyId, outletId };
    },
    /** A fault: sessions name another terminal than this till. */
    answerForTerminal(terminalId: string) {
      answerTerminalId = terminalId;
    },
    /** A fault: a right PIN for `asked` gets `answered`'s session. */
    answerSignInAs(asked: string, answered: string) {
      answerAs = { asked, answered };
    },
    setKitRoute(next: typeof kitRoute) {
      kitRoute = next;
    },
    goOffline(on = true) {
      offline = on;
    },
    changeMenu() {
      menuVersion += 1;
    },
    /** Yetu says the till's staff list changed, on every open roster stream. */
    rosterChanged() {
      const event = new TextEncoder().encode("event: roster\ndata: {}\n\n");
      streams.forEach((controller) => {
        try {
          controller.enqueue(event);
        } catch {
          // A stream the till has closed.
        }
      });
    },
    openRosterStreams: () => streams.length,
  };
}

export type FakeYetu = ReturnType<typeof createFakeYetu>;
