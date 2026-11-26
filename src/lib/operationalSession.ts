export interface OperationalSession {
  /**
   * Yetu's bearer token for this person at this till. Empty while Yetu is
   * still confirming a sign-in the till opened on its own PIN check (a
   * pending sign-in, below), and for an offline-cash session.
   */
  token: string;
  expiresAt: string;
  tenantId: string;
  propertyId: string;
  outletId: string;
  terminalId: string;
  staffId: string;
  assurance: "RESTRICTED";
  mode?: string;
  /** Pass 4: stations this display shows. Empty = all. */
  prepStations?: string[];
  terminalName?: string;
  /** The hotel and the outlet as the manager named them (F-252). */
  propertyName?: string;
  outletName?: string;
  /** This property's authoritative effective capabilities (R6A-C), e.g.
   *  ["CORE","POS"] or ["CORE","LODGING","POS"] — never derived from
   *  property_type. UX composition only; every mutation is still
   *  re-checked against this same authority server-side. Optional only so
   *  existing fixtures that predate R6A-C keep compiling; every real login
   *  populates it (falls back to `[]`, i.e. hides everything gated on it,
   *  when genuinely absent). */
  capabilities?: string[];
  /** This staff member's own "resource.action" POS grants at this
   *  property (R6A-C), e.g. "pos.payment.record". Deliberately excludes
   *  pos.order.void and the shift-close variance override, which a
   *  DIFFERENT supervisor authorizes with their own PIN at the moment
   *  they enter it — never hide those two using this list. */
  permissions?: string[];
}

/**
 * How long a request made just after the PIN waits for Yetu's session
 * (Plan C, 2026-11-21). The till opens on its own check of the PIN and Yetu
 * signs the person in behind it: normally about 0.6 s from Tanzania (a round
 * trip to the EU server is about 280 ms, plus Yetu's own PIN check). A tap
 * made meanwhile waits for that session. On a slow or busy line it can take a
 * few seconds; past 15 s the line is down or Yetu is not answering (the till's
 * native client gives up connecting after 10 s), and the person is signed out
 * with words rather than left tapping a till that records nothing. Every
 * held request is then dropped, never sent.
 */
export const SERVER_SESSION_WAIT_MS = 15_000;

/** Why a sign-in ended without the person asking. */
export type SignInEnd =
  /** Yetu did not confirm the sign-in within SERVER_SESSION_WAIT_MS. */
  | { kind: "no-answer" }
  /**
   * Yetu refused the session (a 401 on a request sent with it); `problem` is
   * its problem JSON, or null when the answer was not one (an edge's page is
   * never words for the screen).
   */
  | { kind: "refused"; problem: object | null };

/** Why requests held for a sign-in were dropped, in words for whoever asked. */
export const HELD_REQUEST_WORDS = {
  /** Signed out, switched, refused, or no answer from Yetu. */
  signedOut: "This was not sent: the person who asked for it is no longer signed in.",
  /** The same person carries on taking cash offline (the till's offline lease). */
  offline: "This was not sent: Yetu can't be reached, so the till is taking cash offline now. Do it again there.",
} as const;

/** A request made under a sign-in that ended before it could be sent: it is dropped. */
export class HeldRequestDroppedError extends Error {
  constructor(readonly why: keyof typeof HELD_REQUEST_WORDS = "signedOut") {
    super(HELD_REQUEST_WORDS[why]);
    this.name = "HeldRequestDroppedError";
  }
}

/**
 * One person's sign-in at this till. Its `session` is the object everyone
 * reads (getOperationalSession); a pending sign-in fills in its token when
 * Yetu confirms it, so the object stays the same for the whole sign-in and
 * "the same session" still means "the same sign-in" (print recovery relies on it).
 */
interface SignIn {
  readonly key: number;
  readonly session: OperationalSession;
  readonly staffId: string;
  state: "pending" | "confirmed" | "ended";
  /** Why it ended, for the words its dropped requests carry. */
  endedBecause: keyof typeof HELD_REQUEST_WORDS;
  readonly settled: Promise<void>;
  settle: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** A sign-in the till opened on its own PIN check, waiting for Yetu. Opaque to callers. */
export interface PendingSignIn {
  readonly session: OperationalSession;
}

/** The sign-in a request was sent under. Opaque to callers. */
export interface SentUnder {
  readonly session: OperationalSession;
}

let current: SignIn | null = null;
let nextKey = 1;
let onEnded: ((end: SignInEnd, session: OperationalSession) => void) | null = null;
let onTokenRefused: ((session: OperationalSession) => void) | null = null;
const keys = new WeakMap<OperationalSession, number>();
// When each session last went to Yetu (ms): Yetu ends one left unused for 30 minutes.
const lastUse = new WeakMap<OperationalSession, number>();

/** A request with `session`'s token was answered by Yetu (or Yetu just made the session): Yetu counts it as used now. */
export function noteSessionUsed(session: OperationalSession): void {
  if (session.token) lastUse.set(session, Date.now());
}

/** When `session` last went to Yetu, as far as this till knows (undefined: never). */
export function sessionLastUsedAt(session: OperationalSession): number | undefined {
  return lastUse.get(session);
}

function signInFor(session: OperationalSession, state: SignIn["state"]): SignIn {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const signIn: SignIn = { key: nextKey++, session, staffId: session.staffId, state, endedBecause: "signedOut", settled, settle, timer: null };
  keys.set(session, signIn.key);
  if (state !== "pending") settle();
  return signIn;
}

function end(signIn: SignIn | null, because: SignIn["endedBecause"] = "signedOut"): void {
  if (!signIn || signIn.state === "ended") return;
  signIn.state = "ended";
  signIn.endedBecause = because;
  if (signIn.timer) clearTimeout(signIn.timer);
  signIn.timer = null;
  // Wakes every request held for it: they see it ended and are dropped.
  signIn.settle();
}

/** Ends `signIn` by itself (no answer, or refused) and tells the device session, which signs the person out. */
function endByItself(signIn: SignIn, why: SignInEnd): void {
  if (current !== signIn || signIn.state === "ended") return;
  end(signIn);
  current = null;
  onEnded?.(why, signIn.session);
}

export function getOperationalSession(): OperationalSession | null {
  return current?.session ?? null;
}

/** A session Yetu has already given (or an offline-cash one): requests use it at once. */
export function setOperationalSession(session: OperationalSession | null): void {
  end(current);
  current = session ? signInFor(session, "confirmed") : null;
  // A session Yetu just gave has just been used; one kept for switching back keeps its own last use.
  if (session && !lastUse.has(session)) noteSessionUsed(session);
}

/**
 * Yetu can't be reached, and the same person carries on with the till's
 * offline lease: requests held for their pending sign-in are dropped with
 * words that say so.
 */
export function moveToOfflineCash(session: OperationalSession): void {
  end(current, current?.staffId === session.staffId ? "offline" : "signedOut");
  current = signInFor(session, "confirmed");
}

/** Nobody is signed in. Requests still held for the sign-in that ends are dropped. */
export function clearOperationalSession(): void {
  end(current);
  current = null;
}

/**
 * The till opened for this person on its own PIN check; Yetu's session
 * follows. Requests made from now wait for it (sessionForRequest), for at
 * most SERVER_SESSION_WAIT_MS from now.
 */
export function beginPendingSignIn(session: OperationalSession): PendingSignIn {
  end(current);
  const signIn = signInFor(session, "pending");
  signIn.timer = setTimeout(() => endByItself(signIn, { kind: "no-answer" }), SERVER_SESSION_WAIT_MS);
  current = signIn;
  return signIn;
}

/**
 * Yetu's answer for a pending sign-in. It is taken only by the sign-in it
 * answers, while that sign-in is still the till's, and only for the same
 * person: a late answer for someone who has since switched away is never put
 * on the next person's session, so their requests never go out under it.
 * True when the session now has its token.
 */
export function confirmPendingSignIn(pending: PendingSignIn, server: OperationalSession): boolean {
  const signIn = pending as SignIn;
  // Still pending means still the till's: every way the till replaces a sign-in
  // (another person, a switch, a sign-out, offline cash, a refusal) ends it first.
  if (signIn.state !== "pending" || server.staffId !== signIn.staffId) return false;
  const session = signIn.session;
  Object.assign(session, {
    ...server,
    mode: server.mode ?? session.mode,
    prepStations: server.prepStations ?? session.prepStations,
    terminalName: server.terminalName ?? session.terminalName,
    propertyName: server.propertyName ?? session.propertyName,
    outletName: server.outletName ?? session.outletName,
  });
  signIn.state = "confirmed";
  noteSessionUsed(session);
  if (signIn.timer) clearTimeout(signIn.timer);
  signIn.timer = null;
  signIn.settle();
  return true;
}

/** Still waiting for Yetu: true only for the till's current, pending sign-in. */
export function isPendingSignIn(session: OperationalSession | null): boolean {
  return Boolean(session && current?.session === session && current.state === "pending");
}

/** A number for each sign-in, the same from opening to Yetu's confirmation. */
export function signInKeyOf(session: OperationalSession | null): number | undefined {
  return session ? keys.get(session) : undefined;
}

/** The device session listens here to sign a person out when their sign-in ends by itself. */
export function onSignInEnded(listener: (end: SignInEnd, session: OperationalSession) => void): () => void {
  onEnded = listener;
  return () => {
    if (onEnded === listener) onEnded = null;
  };
}

/**
 * Every session Yetu answers 401 for, whether or not it is still the till's:
 * the device session forgets it (a kept session for switching back is dead).
 */
export function onSessionTokenRefused(listener: (session: OperationalSession) => void): () => void {
  onTokenRefused = listener;
  return () => {
    if (onTokenRefused === listener) onTokenRefused = null;
  };
}

/**
 * The session a request is sent with. A request made while the sign-in is
 * pending waits for Yetu's session; one made under a sign-in that ends
 * (refused, no answer, or the person switched) is dropped, never sent.
 * Null: nobody is signed in.
 */
export async function sessionForRequest(): Promise<SentUnder | null> {
  const signIn = current;
  if (!signIn) return null;
  if (signIn.state === "pending") await signIn.settled;
  if (signIn.state !== "confirmed") throw new HeldRequestDroppedError(signIn.endedBecause);
  return signIn;
}

/**
 * Yetu answered 401 to a request sent with a session: that session is over
 * (removed, locked, a new PIN, the till revoked), and so is the sign-in if it
 * is still the till's. A 401 for an earlier person's request never signs out
 * the person now at the till.
 */
export function sessionRefused(sentUnder: SentUnder, problem: object | null): void {
  const signIn = sentUnder as SignIn;
  if (!signIn.session.token) return;
  onTokenRefused?.(signIn.session);
  endByItself(signIn, { kind: "refused", problem });
}

/**
 * The same, for a call made outside the request client with `session`'s
 * token (the offline start-up): Yetu said 401, so that session is over.
 */
export function sessionEndedByYetu(session: OperationalSession): void {
  if (!session.token) return;
  if (current?.session === session) sessionRefused(current, null);
  else onTokenRefused?.(session);
}

export class SessionExpiredError extends Error {
  constructor(message = "Operational session expired") {
    super(message);
    this.name = "SessionExpiredError";
  }
}
