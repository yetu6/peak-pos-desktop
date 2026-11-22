import { bytesToB64Url, signChallengeNonce } from "./deviceCrypto";
import type { OperationalSession } from "./operationalSession";
import type { TerminalBinding } from "./offlineAuthorization";
import { placeFrom, type TillPlace } from "./tillPlace";
import { yetuFetch } from "./yetuFetch";

export class DeviceNotApprovedError extends Error {
  constructor(message = "This register has not been approved yet") {
    super(message);
    this.name = "DeviceNotApprovedError";
  }
}

export class StaffLoginRejectedError extends Error {
  constructor(
    message = "Device or credentials were not accepted",
    /** Yetu's refusal as it came (its problem answer), for the words when it signs someone out. */
    readonly problem: { code?: string; detail?: string } | null = null,
  ) {
    super(message);
    this.name = "StaffLoginRejectedError";
  }
}

/**
 * The PIN typed is this person's setup code (409 POS_PIN_SETUP_REQUIRED, sent
 * only when the code is right): they choose their own PIN now, at this till.
 */
export class StaffPinSetupRequiredError extends Error {
  constructor(message = "Choose your own PIN.") {
    super(message);
    this.name = "StaffPinSetupRequiredError";
  }
}

/** The setup code is past its time (401 POS_SETUP_CODE_EXPIRED): a manager issues a new one. */
export class StaffSetupCodeExpiredError extends Error {
  constructor(message = "This setup code has expired.") {
    super(message);
    this.name = "StaffSetupCodeExpiredError";
  }
}

/** Words for a refused new PIN when Yetu's answer has none of its own. */
export const NEW_PIN_REFUSED_WORDS = "Choose a different six-digit PIN, one nobody could guess.";

/** Yetu refused the PIN the person chose (422); `words` is Yetu's own sentence saying why. */
export class StaffNewPinRefusedError extends Error {
  constructor(readonly words: string) {
    super("The new PIN was not accepted.");
    this.name = "StaffNewPinRefusedError";
  }
}

/**
 * Yetu refused a new PIN at the lock screen (403: this person approves at the
 * till, so their new PIN comes from the office). `words` is Yetu's own sentence.
 */
export class PinResetRefusedError extends Error {
  constructor(readonly words: string) {
    super("The new PIN was not set.");
    this.name = "PinResetRefusedError";
  }
}

/** Named setting: the wait after a 429 that came with no time at all (Yetu's limiter always sends one). */
export const SIGN_IN_FALLBACK_WAIT_SECONDS = 60;

/**
 * Yetu limits sign-in attempts from one address (429 on /pos/sessions). The
 * till waits as long as Yetu asked (Retry-After, else Yetu's own sentence)
 * before the next attempt, and never treats it as being offline.
 */
export class StaffLoginRateLimitedError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    message = "Too many sign-in attempts. Wait before trying again.",
  ) {
    super(message);
    this.name = "StaffLoginRateLimitedError";
  }
}

/**
 * How long a 429 asked the till to wait. A web view reading a cross-origin
 * answer sees no Retry-After (Yetu does not expose it), so Yetu's own sentence
 * is read too.
 */
export async function retryAfterSecondsOf(response: Response): Promise<number> {
  const header = response.headers.get("Retry-After")?.trim() ?? "";
  if (/^\d+$/.test(header)) return Number(header);
  const body = (await readJson(response)) as { detail?: unknown } | null;
  const said = typeof body?.detail === "string" ? /in (\d+) seconds?/i.exec(body.detail) : null;
  return said ? Number(said[1]) : SIGN_IN_FALLBACK_WAIT_SECONDS;
}

/**
 * Peak refused a challenge for a till that was already paired. HTTP is 401
 * for unpaired and revoked alike; the till knows it used to be trusted.
 */
export class DeviceRevokedError extends Error {
  constructor(message = "This register is no longer trusted. Pair it again.") {
    super(message);
    this.name = "DeviceRevokedError";
  }
}

export interface PairingRequest {
  pairingRequestId: string;
  pairingCode: string;
  claimToken: string;
  /** Encoded as QR: YETU-POS:1:<pairingCode>. Never contains claimToken. */
  qrPayload?: string;
  fingerprint: string;
  expiresAt: string;
}

export type PairingWaitStatus =
  | "PENDING"
  | "CONSUMED"
  | "REJECTED"
  | "EXPIRED";

export interface PairingStatus {
  status: PairingWaitStatus;
  terminalId?: string;
  /** Authoritative workspace mode from the approved terminal row. */
  mode?: string;
  expiresAt?: string;
  offlineAuthority?: TerminalBinding;
}

export interface DeviceChallenge {
  challengeId: string;
  nonce: string;
  expiresAt: string;
	/** Who may sign in here, by name: Yetu sends no staff number (2026-10-27). */
	staff?: Array<{ id: string; displayName: string; needsSetup?: boolean }>;
}

export interface RosterEntry {
  fullName: string;
  /** The local sequence to type on this terminal ("00042"), not the full staff number. */
  staffNumber: string;
  /** New here: signs in with the setup code a manager gave them, then chooses their own PIN at the till. */
  needsSetup?: boolean;
}

function publicJsonHeaders(): HeadersInit {
  return { "Content-Type": "application/json" };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function readProblem(response: Response): Promise<{ code?: string; detail?: string }> {
  const body = (await readJson(response)) as Record<string, unknown> | null;
  return {
    code: typeof body?.code === "string" ? body.code : undefined,
    detail: typeof body?.detail === "string" ? body.detail : undefined,
  };
}

/** Human copy for the till. Never a stack trace. */
export function humanDeviceError(error: unknown): string {
  if (error instanceof DeviceNotApprovedError) {
    return "Not approved yet. Ask a manager to enter this pairing code.";
  }
  if (error instanceof DeviceRevokedError) {
    return "This register is no longer trusted. Pair it again.";
  }
  if (error instanceof StaffLoginRejectedError) {
    return "That staff number or PIN was not accepted.";
  }
  if (error instanceof StaffLoginRateLimitedError) {
    return error.message;
  }
  if (error instanceof StaffSetupCodeExpiredError) {
    return "This setup code has expired. Ask your manager for a new one.";
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/fetch|network|Failed to fetch|ECONNREFUSED|NetworkError/i.test(msg)) {
    return "Can't reach Peak. Check the server address.";
  }
  if (/HTTP 404/.test(msg)) {
    return "Can't reach Peak. Check the server address.";
  }
  if (/HTTP 5\d\d/.test(msg)) {
    return "Peak is not responding. Try again in a moment.";
  }
  if (/denied/i.test(msg)) {
    return "This pairing was denied. Generate a new code.";
  }
  if (/expired/i.test(msg)) {
    return "This code expired. Generate a new one.";
  }
  if (/revok/i.test(msg)) {
    return "This register is no longer trusted. Pair it again.";
  }
  return "Something went wrong. Try again.";
}

export function isDeviceNetworkFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /fetch|network|Failed to fetch|ECONNREFUSED|NetworkError|HTTP 5\d\d/i.test(message);
}

export async function requestPairing(
  baseUrl: string,
  publicKey: string,
  deviceCredentialHash: string,
): Promise<PairingRequest> {
  const response = await yetuFetch(`${baseUrl}/api/v1/pos/pairing-requests`, {
    method: "POST",
    headers: publicJsonHeaders(),
    body: JSON.stringify({ publicKey, deviceCredentialHash }),
  });
  if (!response.ok) {
    throw new Error(`Pairing request failed with HTTP ${response.status}`);
  }
  const body = (await readJson(response)) as PairingRequest;
  if (
    !body?.pairingRequestId ||
    !body.pairingCode ||
    !body.claimToken ||
    !body.fingerprint ||
    !body.expiresAt ||
    !Number.isFinite(Date.parse(body.expiresAt))
  ) {
    throw new Error("Pairing request returned an incomplete response");
  }
  return body;
}

const PAIRING_WAIT_STATUSES: readonly PairingWaitStatus[] = [
  "PENDING",
  "CONSUMED",
  "REJECTED",
  "EXPIRED",
];

/** Polling requires the terminal-only claim token; request UUID alone reveals nothing. */
export async function getPairingStatus(
  baseUrl: string,
  pairingRequestId: string,
  claimToken: string,
): Promise<PairingStatus> {
  const response = await yetuFetch(
    `${baseUrl}/api/v1/pos/pairing-requests/${pairingRequestId}`,
    { headers: { "X-Peak-Pairing-Token": claimToken } },
  );
  if (!response.ok) {
    throw new Error(`Pairing status failed with HTTP ${response.status}`);
  }
  const body = (await readJson(response)) as Partial<PairingStatus>;
  if (!body?.status || !PAIRING_WAIT_STATUSES.includes(body.status)) {
    throw new Error("Pairing status returned an incomplete response");
  }
  const terminalId = optionalId(body.terminalId);
  if (body.status === "CONSUMED" && !terminalId) {
    throw new Error("Pairing status returned an incomplete response");
  }
  const offlineAuthority = isTerminalBinding(body.offlineAuthority)
    ? body.offlineAuthority
    : undefined;
  return {
    status: body.status,
    terminalId,
    mode: optionalId(body.mode),
    expiresAt: optionalId(body.expiresAt),
    offlineAuthority,
  };
}

function isTerminalBinding(value: unknown): value is TerminalBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Partial<TerminalBinding>;
  return (
    typeof binding.terminalId === "string" &&
    Number.isSafeInteger(binding.credentialEpoch) &&
    typeof binding.propertyId === "string" &&
    typeof binding.outletId === "string" &&
    typeof binding.registerId === "string" &&
    typeof binding.trustKeyId === "string" &&
    typeof binding.trustPublicKeyB64 === "string" &&
    typeof binding.configurationPayloadB64 === "string" &&
    Number.isSafeInteger(binding.revocationGeneration) &&
    Number.isSafeInteger(binding.pairedAtMs)
  );
}

export function generateDeviceCredential(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToB64Url(bytes);
}

export async function deviceCredentialDigest(credential: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(credential)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function issueChallenge(
  baseUrl: string,
	terminalId: string,
	deviceCredential = terminalId,
): Promise<DeviceChallenge | null> {
	const response = await yetuFetch(`${baseUrl}/api/v1/pos/device/challenges`, {
    method: "POST",
    headers: publicJsonHeaders(),
		body: JSON.stringify({ terminalId, deviceCredential }),
  });
  if (response.status === 401) return null;
  if (!response.ok) {
    throw new Error(`Challenge failed with HTTP ${response.status}`);
  }
  const body = (await readJson(response)) as DeviceChallenge;
  if (!body?.challengeId || !body.nonce) {
    throw new Error("Challenge returned an incomplete response");
  }
  return body;
}

/** Device presence for Hospitality Web connectivity (ONLINE/STALE/OFFLINE). */
export async function sendHeartbeat(
  baseUrl: string,
  terminalId: string,
  deviceCredential: string,
): Promise<void> {
  const response = await yetuFetch(
    `${baseUrl}/api/v1/pos/terminals/${encodeURIComponent(terminalId)}/heartbeat`,
    {
      method: "POST",
      headers: publicJsonHeaders(),
      body: JSON.stringify({ deviceCredential }),
    },
  );
  if (response.status === 401) {
    throw new DeviceRevokedError();
  }
  if (!response.ok && response.status !== 204) {
    throw new Error(`Heartbeat failed with HTTP ${response.status}`);
  }
}

function optionalId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredId(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * "Who's using this terminal?" — a tap-to-select roster so a waiter never has to remember or
 * type a staff number. A convenience, not a hard requirement: any failure (device not yet
 * approved, revoked, offline, malformed response) resolves to an empty list rather than
 * throwing, so the till always falls back to manual staff-number entry instead of blocking the
 * lock screen. Real revocation is still caught the moment PIN entry is actually attempted.
 */
export async function fetchStaffRoster(
  baseUrl: string,
	terminalId: string,
	deviceCredential = terminalId,
): Promise<RosterEntry[]> {
  return (await fetchLockScreen(baseUrl, terminalId, deviceCredential)).staff;
}

/**
 * The lock screen's staff list and the till's names (F-252), from one
 * challenge. The challenge itself comes back too: the next sign-in signs it
 * instead of asking for another (Plan C: one round trip after the PIN).
 */
export async function fetchLockScreen(
  baseUrl: string,
	terminalId: string,
	deviceCredential = terminalId,
): Promise<{ staff: RosterEntry[]; place: TillPlace; challenge?: DeviceChallenge }> {
  try {
		const challenge = await issueChallenge(baseUrl, terminalId, deviceCredential);
    if (!challenge) return { staff: [], place: {} };
    return {
      staff: (challenge.staff ?? []).map((entry) => ({
        fullName: entry.displayName,
        staffNumber: entry.id,
        needsSetup: entry.needsSetup === true,
      })),
      place: placeFrom(challenge),
      challenge,
    };
  } catch {
    return { staff: [], place: {} };
  }
}

/** How the till proves itself to Yetu: its identity, and the key that signs a challenge. */
export interface DeviceProof {
  baseUrl: string;
  deviceCode?: string;
	terminalId?: string;
	deviceCredential?: string;
  privateKeyPkcs8?: string;
  signChallenge?: (nonce: string) => Promise<string>;
  /** True when this till already completed pairing. A 401 challenge is then revocation. */
  previouslyApproved?: boolean;
  /**
   * A challenge Yetu gave this till moments ago (the lock screen's), unused
   * and with time left: signed instead of asking for a new one.
   */
  challenge?: DeviceChallenge;
}

/** A challenge from Yetu (the one given, else a fresh one), signed by this till. */
async function signedChallenge(args: DeviceProof): Promise<{ challengeId: string; signature: string }> {
	const terminalId = args.terminalId ?? "";
	const credential = args.deviceCredential ?? args.deviceCode;
	const challenge = args.challenge ?? (await issueChallenge(args.baseUrl, terminalId, credential));
  if (!challenge) {
    if (args.previouslyApproved) throw new DeviceRevokedError();
    throw new DeviceNotApprovedError();
  }
  return { challengeId: challenge.challengeId, signature: await signNonce(args, challenge.nonce) };
}

/** The till's device key signs a challenge's nonce: natively in the till, with the test key elsewhere. */
async function signNonce(args: DeviceProof, nonce: string): Promise<string> {
  if (args.signChallenge) return args.signChallenge(nonce);
  if (args.privateKeyPkcs8) return signChallengeNonce(args.privateKeyPkcs8, nonce);
  throw new Error("Device signing authority is unavailable");
}

/**
 * Proof that this till holds its device key, for a request that carries no
 * staff session (the sign-in kit): a fresh device challenge from Yetu, used
 * once, signed with the key. The same proof POST /pos/sessions takes; never
 * the lock screen's challenge, which the next sign-in signs. Null: Yetu gave
 * no challenge (401), so it no longer knows this till.
 */
export async function proveDeviceKey(args: DeviceProof): Promise<{ challengeId: string; signature: string } | null> {
  const challenge = await issueChallenge(args.baseUrl, args.terminalId ?? "", args.deviceCredential ?? args.deviceCode);
  if (!challenge) return null;
  return { challengeId: challenge.challengeId, signature: await signNonce(args, challenge.nonce) };
}

export async function createStaffSession(args: DeviceProof & {
  staffNumber: string;
  /** The person's PIN, or the setup code a manager gave them. */
  pin: string;
  /** With a setup code as `pin`: the PIN the person chose, which they sign in with from now on. */
  newPin?: string;
}): Promise<OperationalSession> {
  const { challengeId, signature } = await signedChallenge(args);
	const response = await yetuFetch(`${args.baseUrl}/api/v1/pos/sessions`, {
    method: "POST",
    headers: publicJsonHeaders(),
    body: JSON.stringify({
			challengeId,
			signature,
			staffId: args.staffNumber,
      pin: args.pin,
      newPin: args.newPin,
    }),
  });
  if (response.status === 401) {
    const problem = await readProblem(response);
    if (problem.code === "POS_SETUP_CODE_EXPIRED") throw new StaffSetupCodeExpiredError();
    // The lock screen's challenge was spent or ran out: Yetu checked no PIN, so ask once with a fresh one.
    if (problem.code === "POS_CHALLENGE_INVALID" && args.challenge) return createStaffSession({ ...args, challenge: undefined });
    throw new StaffLoginRejectedError(undefined, problem);
  }
  if (response.status === 429) throw new StaffLoginRateLimitedError(await retryAfterSecondsOf(response));
  if (response.status === 409 && !args.newPin) {
    if ((await readProblem(response)).code === "POS_PIN_SETUP_REQUIRED") throw new StaffPinSetupRequiredError();
  } else if (response.status === 422 && args.newPin) {
    const { detail } = await readProblem(response);
    throw new StaffNewPinRefusedError(detail?.trim() || NEW_PIN_REFUSED_WORDS);
  }
  if (!response.ok) {
    throw new Error(`Staff session failed with HTTP ${response.status}`);
  }
  return sessionFromAnswer((await readJson(response)) as Record<string, unknown>);
}

/**
 * Somebody who forgot their PIN chooses a new one at the lock screen, on their
 * own, and is signed in with it; Yetu tells the owner and General Manager
 * (owner, 2026-11-07; POST /pos/sessions/pin-reset). The till proves itself as
 * at sign-in.
 */
export async function resetStaffPin(args: DeviceProof & {
  staffNumber: string;
  newPin: string;
}): Promise<OperationalSession> {
  const { challengeId, signature } = await signedChallenge(args);
	const response = await yetuFetch(`${args.baseUrl}/api/v1/pos/sessions/pin-reset`, {
    method: "POST",
    headers: publicJsonHeaders(),
    body: JSON.stringify({
			challengeId,
			signature,
			staffId: args.staffNumber,
      newPin: args.newPin,
    }),
  });
  if (response.status === 401) throw new StaffLoginRejectedError();
  if (response.status === 429) throw new StaffLoginRateLimitedError(await retryAfterSecondsOf(response));
  if (response.status === 422) {
    const { detail } = await readProblem(response);
    throw new StaffNewPinRefusedError(detail?.trim() || NEW_PIN_REFUSED_WORDS);
  }
  if (response.status === 403) {
    const { detail } = await readProblem(response);
    throw new PinResetRefusedError(detail?.trim() || "Your new PIN comes from the office: ask the owner or General Manager.");
  }
  if (!response.ok) {
    throw new Error(`New PIN failed with HTTP ${response.status}`);
  }
  return sessionFromAnswer((await readJson(response)) as Record<string, unknown>);
}

/** The session Yetu answered a sign-in with, checked for what the till needs. */
function sessionFromAnswer(body: Record<string, unknown>): OperationalSession {
	const expiresAt = requiredId(body.expiresAt);
	const tenantId = requiredId(body.tenantId);
	const propertyId = requiredId(body.propertyId);
	const outletId = requiredId(body.outletId);
	const terminalIdFromServer = requiredId(body.terminalId);
	const staffId = requiredId(body.staffId);
	if (
		typeof body?.token !== "string" || body.token.length < 32 ||
		!expiresAt || !Number.isFinite(Date.parse(expiresAt)) ||
		!tenantId || !propertyId || !outletId || !terminalIdFromServer || !staffId ||
		body.assurance !== "RESTRICTED"
	) {
		throw new StaffLoginRejectedError("Peak returned an incomplete POS session");
  }
  return {
    token: body.token,
		expiresAt,
		tenantId,
		propertyId,
		outletId,
		terminalId: terminalIdFromServer,
		staffId,
		assurance: "RESTRICTED",
    mode: optionalId(body.mode),
    terminalName: optionalId(body.terminalName),
    propertyName: placeFrom(body).propertyName,
    outletName: placeFrom(body).outletName,
    prepStations: stringArray(body.prepStations),
		capabilities: stringArray(body.capabilities),
		permissions: stringArray(body.permissions),
  };
}

/** Defensive against an older, un-patched backend that has not deployed
 *  R6A-C yet: missing/malformed capabilities or permissions degrade to an
 *  empty list (fail closed on visibility) rather than throwing. */
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}
