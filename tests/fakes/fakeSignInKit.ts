import type { SignInKitStore, SignInResult, SignInTerminal } from "../../src/lib/signInKit";

/**
 * The till's native kit store (src-tauri/src/local_store/sign_in_kit.rs) for
 * tests in the web view, with its rules where sign-in depends on them:
 * - a kit installs only as new or newer than the last one (KIT_ROLLBACK), and
 *   only for this till; a clear keeps the count and raises the mark;
 * - no kit, an expired kit or a person not on it: Unknown; no copy: NoCopy;
 * - wrong PINs count per person and copy version, the one that reaches
 *   maxAttempts locks for baseLockoutMs and each further one doubles it;
 *   a server lock is Locked; a right PIN clears the count.
 * The PIN copy is fake-copy:<pin>, as tests/fakes/fakeYetu.ts writes it.
 */
interface KitPerson {
  staffId: string;
  displayName: string;
  tillCopyPhc?: string;
  copyVersion?: string;
  lockedUntilMs?: number;
  maxAttempts: number;
  baseLockoutMs: number;
  roleCode: string;
  permissions: string[];
}

interface Kit {
  terminalId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  staff: KitPerson[];
  terminal: SignInTerminal;
}

function decode(text: string): Kit {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(decodeURIComponent(escape(atob(base64)))) as Kit;
}

export function createFakeSignInKit(terminalId: string, now: () => number = () => Date.now()) {
  let kit: Kit | null = null;
  let mark = 0;
  let nonce: string | null = null;
  const counts = new Map<string, { attempts: number; lockedUntil: number | null }>();
  const verified: Array<{ staffId: string; result: SignInResult["kind"]; untilMs?: number }> = [];

  const store: SignInKitStore = {
    async newNonce() {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      nonce = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return nonce;
    },
    async install(signed) {
      const next = decode(signed.signedKit);
      if (next.terminalId !== terminalId || next.expiresAtMs <= now()) return { kind: "refused", reason: "INVALID_AUTHORIZATION" };
      if (next.issuedAtMs < mark) return { kind: "rollback" };
      kit = next;
      mark = next.issuedAtMs;
      nonce = null;
      return { kind: "installed", summary: { terminalId, issuedAtMs: next.issuedAtMs, expiresAtMs: next.expiresAtMs, staffCount: next.staff.length } };
    },
    async verify(staffId, pin) {
      const result = check(staffId, pin);
      verified.push(result.kind === "locked" ? { staffId, result: result.kind, untilMs: result.untilMs } : { staffId, result: result.kind });
      return result;
    },
    async clear() {
      if (kit) mark = kit.issuedAtMs + 1;
      kit = null;
    },
  };

  function check(staffId: string, pin: string): SignInResult {
    if (!kit || now() >= kit.expiresAtMs) return { kind: "unknown" };
    const person = kit.staff.find((entry) => entry.staffId === staffId);
    if (!person) return { kind: "unknown" };
    if (!person.tillCopyPhc || !person.copyVersion) return { kind: "no-copy" };
    const key = `${staffId}|${person.copyVersion}`;
    const count = counts.get(key) ?? { attempts: 0, lockedUntil: null };
    if (person.lockedUntilMs && now() < person.lockedUntilMs) return { kind: "locked", untilMs: person.lockedUntilMs };
    if (count.lockedUntil && now() < count.lockedUntil) return { kind: "locked", untilMs: count.lockedUntil };
    if (person.tillCopyPhc !== `fake-copy:${pin}`) {
      const attempts = count.attempts + 1;
      if (attempts >= person.maxAttempts) {
        const until = now() + person.baseLockoutMs * 2 ** Math.min(attempts - person.maxAttempts, 16);
        counts.set(key, { attempts, lockedUntil: until });
        return { kind: "locked", untilMs: until };
      }
      counts.set(key, { attempts, lockedUntil: null });
      return { kind: "wrong", attemptsLeft: person.maxAttempts - attempts };
    }
    counts.delete(key);
    return {
      kind: "ok",
      staff: { staffId, displayName: person.displayName, roleCode: person.roleCode, permissions: person.permissions },
      terminal: kit.terminal,
    };
  }

  return {
    store,
    verified,
    /** The people on the kit the till holds now (none: no kit). */
    people: () => kit?.staff.map((person) => person.staffId) ?? [],
    hasKit: () => kit !== null,
  };
}

export type FakeSignInKit = ReturnType<typeof createFakeSignInKit>;
