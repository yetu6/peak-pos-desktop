import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  CHALLENGE_REUSE_MIN_LEFT_MS,
  KEPT_SESSION_IDLE_MS,
  KEPT_SESSION_MIN_LEFT_MS,
  ROSTER_REFRESH_SECONDS,
  SIGN_IN_KIT_REFRESH_MS,
} from "../access/accessSettings";
import {
  kitPinLockedWords,
  kitPinRejectedWords,
  SIGNED_OUT_NO_ANSWER,
  SIGNED_OUT_TOO_MANY,
  signedOutWords,
} from "../access/accessWords";
import { applyOpsTokenToBridge } from "../lib/applyOpsToken";
import { usesRealtimeBridge } from "../lib/peakSocket";
import {
  createStaffSession,
  deviceCredentialDigest,
  DeviceNotApprovedError,
  DeviceRevokedError,
  fetchLockScreen,
  generateDeviceCredential,
  getPairingStatus,
  humanDeviceError,
  isDeviceNetworkFailure,
  PinResetRefusedError,
  proveDeviceKey,
  requestPairing,
  resetStaffPin,
  sendHeartbeat,
  StaffLoginRateLimitedError,
  StaffLoginRejectedError,
  StaffNewPinRefusedError,
  StaffPinSetupRequiredError,
  StaffSetupCodeExpiredError,
  type DeviceChallenge,
  type RosterEntry,
} from "../lib/deviceAuth";
import {
  fetchSignInKit,
  loadNativeSignInKit,
  type SignInKitStore,
  type SignInResult,
} from "../lib/signInKit";
import { yetuFetch } from "../lib/yetuFetch";
import { followRosterStream } from "../lib/rosterStream";
import { generateDeviceKeyPair, rawPublicKeyB64Url } from "../lib/deviceCrypto";
import {
  loadNativeDeviceAuthority,
  type DeviceAuthority,
} from "../lib/nativeDeviceAuthority";
import {
  loadDeviceIdentity,
  loadDeviceKeyStorageStatus,
  saveDeviceIdentity,
  type DeviceIdentityRecord,
  type SecretStore,
} from "../lib/deviceIdentity";
import { useQueryClient } from "@tanstack/react-query";
import { REALTIME_BRIDGE_URL } from "../lib/env";
import { getApiBaseUrl, loadPeakApiUrl, savePeakApiUrl } from "../lib/peakConfig";
import {
  beginPendingSignIn,
  clearOperationalSession,
  confirmPendingSignIn,
  getOperationalSession,
  isPendingSignIn,
  moveToOfflineCash,
  onSessionTokenRefused,
  onSignInEnded,
  sessionEndedByYetu,
  sessionLastUsedAt,
  SERVER_SESSION_WAIT_MS,
  SessionExpiredError,
  setOperationalSession,
  type OperationalSession,
  type PendingSignIn,
} from "../lib/operationalSession";
import { bootstrapOperationalSession, prepareOfflineStart } from "../lib/postLoginBootstrap";
import { forgetPersonData, hasKeptCatalog, keepSignInCatalog, revalidateCatalog } from "../hooks/usePosData";
import { createPosApi } from "../lib/posApi";
import type { POSCatalog } from "../lib/posContracts";
import {
  loadNativeOfflineAuthority,
  type OfflineAuthenticationResult,
  type OfflineAuthority,
  type OfflineEligibilityStatus,
  type TerminalBinding,
} from "../lib/offlineAuthorization";
import { loadLocalPosCore, type LocalPosCore } from "../lib/localPosCore";

/**
 * Shared-terminal shell. DEVICE pairing persists across waiters.
 * STAFF (ops) session is transient. TILL/SHIFT is a separate cashier
 * session in localStorage — Switch Staff must not close it.
 */
export type AppShellState = "UNPAIRED" | "PAIRED_LOCKED" | "OPERATIONAL";

export type DevicePhase =
  | "bootstrapping"
  | "needs-url"
  | "unpaired"
  | "waiting"
  | "locked"
  | "ready";

export function shellStateOf(phase: DevicePhase): AppShellState {
  if (phase === "ready") return "OPERATIONAL";
  if (phase === "locked") return "PAIRED_LOCKED";
  return "UNPAIRED";
}

/**
 * What a sign-in attempt asks of the PIN screen next, when it is more than
 * showing `error`: a new person's setup code was right and they choose their
 * own PIN now, or Yetu refused the PIN they chose and said why.
 */
export type UnlockOutcome =
  | { next: "choose-pin" }
  | { next: "choose-again"; words: string }
  /** A new PIN wasn't set (fbc-peak 00159: an approver's comes from the office): back to the PIN, with Yetu's words. */
  | { next: "reset-refused"; words: string };

export interface DeviceSessionValue {
  phase: DevicePhase;
  shell: AppShellState;
  identity: DeviceIdentityRecord | null;
  session: OperationalSession | null;
  /**
   * The till opened on its own check of the PIN and Yetu's session is still
   * on its way (Plan C). Requests wait for it; realtime connects once it is in.
   */
  serverSessionPending: boolean;
  error: string | null;
  saveApiUrl: (url: string) => Promise<void>;
  startPairing: () => Promise<void>;
  continueAfterApproval: () => Promise<void>;
  resetPairing: () => Promise<void>;
  /** `newPin`: with a setup code as `pin`, the PIN the person chose to sign in with from now on. */
  unlock: (staffNumber: string, pin: string, newPin?: string) => Promise<UnlockOutcome | undefined>;
  /** End the waiter ops session. Does not unpair or close the cashier till. */
  switchStaff: (reason?: string) => void;
  /** Present when the OS secure-store boundary cannot provide hardware-backed storage. */
  keyStorageWarning: string | null;
  /** Tap-to-select staff for this till's own property. Empty when unavailable — never blocks
   *  PIN entry; manual staff-number entry always remains the fallback. */
  roster: RosterEntry[];
  refreshRoster: () => Promise<void>;
  /** Asks Yetu again for the till's offline start-up, for when a shift has opened since sign-in (F-228). */
  prepareOffline: () => Promise<void>;
  offlineEligibility: OfflineEligibilityStatus | null;
  /** After too many sign-in attempts (429): when Yetu allows the next one (ms since the epoch). */
  signInHeldUntil: number | null;
  /**
   * Somebody who forgot their PIN chooses `newPin` on their own (owner,
   * 2026-11-07) and is signed in with it; Yetu tells the owner and General Manager.
   */
  resetPin: (staffNumber: string, newPin: string) => Promise<UnlockOutcome | undefined>;
  /** After Change my PIN: the till gets ready to sign this person in offline with `pin`. */
  readyForOfflineWith: (pin: string) => Promise<void>;
  /** A short confirmation for the till to show once ("Your new PIN is set. …"), then clear. */
  notice: string | null;
  showNotice: (words: string) => void;
  clearNotice: () => void;
}

const DeviceSessionContext = createContext<DeviceSessionValue | null>(null);

export interface DeviceSessionProviderProps {
  children: ReactNode;
  store?: SecretStore;
  baseUrl?: string;
  bridgeUrl?: string;
  applyOpsToken?: (token: string) => Promise<void>;
  /** Tests inject a Peak URL so the first-boot setup screen is skipped. */
  skipUrlSetup?: boolean;
  /** Idle seconds before PIN lock. Peak `expiresAt` still locks independently. */
  idleLockSeconds?: number;
  deviceAuthority?: DeviceAuthority;
  offlineAuthority?: OfflineAuthority;
  localPosCore?: LocalPosCore;
  /** The till's sign-in kit (Plan C); the native store in the till, a test's own elsewhere. */
  signInKit?: SignInKitStore;
}

/** Pairing contract: 2s for the first 60s, then 5s, never slower than 15s. */
function pairingPollDelay(elapsedMs: number): number {
  if (elapsedMs < 60_000) return 2_000;
  if (elapsedMs < 180_000) return 5_000;
  return 15_000;
}

const HEARTBEAT_MS = 60_000;

export function DeviceSessionProvider({
  children,
  store,
  baseUrl,
  bridgeUrl = REALTIME_BRIDGE_URL,
  applyOpsToken = (token) => usesRealtimeBridge() ? applyOpsTokenToBridge(token, bridgeUrl) : Promise.resolve(),
  skipUrlSetup = Boolean(baseUrl),
  deviceAuthority,
  offlineAuthority,
  localPosCore,
  signInKit,
}: DeviceSessionProviderProps) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<DevicePhase>("bootstrapping");
  const [identity, setIdentity] = useState<DeviceIdentityRecord | null>(null);
  const [session, setSession] = useState<OperationalSession | null>(null);
  const [serverSessionPending, setServerSessionPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [apiUrl, setApiUrl] = useState<string | null>(baseUrl ?? null);
  const [keyStorageWarning, setKeyStorageWarning] = useState<string | null>(null);
  const [roster, setRoster] = useState<RosterEntry[]>([]);
  const [offlineEligibility, setOfflineEligibility] =
    useState<OfflineEligibilityStatus | null>(null);
  const [signInHeldUntil, setSignInHeldUntil] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const identityRef = useRef(identity);
  const authorityRef = useRef<DeviceAuthority | null>(deviceAuthority ?? null);
  const offlineAuthorityRef = useRef<OfflineAuthority | null>(offlineAuthority ?? null);
  const localPosCoreRef = useRef<LocalPosCore | null>(localPosCore ?? null);
  const signInKitRef = useRef<SignInKitStore | null>(signInKit ?? null);
  // Each person's own Yetu session on this till, for switching back (in memory only, never stored).
  const keptSessions = useRef(new Map<string, OperationalSession>());
  // The challenge the lock screen fetched with its names: the next sign-in signs it.
  const lockChallenge = useRef<DeviceChallenge | null>(null);
  // Set when Yetu said the till now sells somewhere else: until a kit asked for after that is in, the place
  // Yetu named (kept in the identity) wins over the older kit's.
  const rememberedPlaceSince = useRef<number | null>(null);
  // The offline lease's PIN check for each sign-in attempt, once: two paths may want it (readyForOffline and a
  // kept session's online check), and each check counts on the lease. Keyed by the attempt, never by a kept
  // session, which comes back on every switch back.
  const leaseChecks = useRef(new WeakMap<object, Promise<OfflineAuthenticationResult>>());
  identityRef.current = identity;

  const peakUrl = baseUrl ?? apiUrl ?? getApiBaseUrl();

  const refreshKeyStorageStatus = useCallback(async () => {
    if (store) {
      setKeyStorageWarning(null);
      return;
    }
    const status = await loadDeviceKeyStorageStatus();
    setKeyStorageWarning(status && !status.hardwareBacked ? status.warning : null);
  }, [store]);

  const persist = useCallback(
    async (next: DeviceIdentityRecord) => {
      await saveDeviceIdentity(next, store);
      identityRef.current = next;
      setIdentity(next);
      await refreshKeyStorageStatus();
    },
    [store, refreshKeyStorageStatus],
  );

  const clearExpiry = useCallback(() => {
    if (expiryTimer.current) clearTimeout(expiryTimer.current);
    expiryTimer.current = null;
  }, []);

  const clearStaffAuthority = useCallback(() => {
    clearExpiry();
    clearOperationalSession();
    setSession(null);
    setServerSessionPending(false);
    // Orders, approvers and the shift were read for the person leaving; the menu stays (Plan C).
    forgetPersonData(queryClient);
    void offlineAuthorityRef.current?.clearStaffSession().catch(() => undefined);
    void applyOpsToken("").catch(() => undefined);
  }, [applyOpsToken, clearExpiry, queryClient]);

  const switchStaff = useCallback(
    (reason?: string) => {
      clearStaffAuthority();
      // Do not touch the cashier till id in localStorage and do not unpair.
      setPhase("locked");
      setError(reason ?? null);
    },
    [clearStaffAuthority],
  );

  const armExpiry = useCallback(
    (next: OperationalSession) => {
      clearExpiry();
      const expiresAt = Date.parse(next.expiresAt);
      if (!Number.isFinite(expiresAt)) return;
      const delay = Math.max(0, expiresAt - Date.now());
      // browsers clamp setTimeout to a signed 32-bit int; a far-future Peak
      // expiry must not fire in 1ms and lock the till.
      if (delay > 2_147_483_647) return;
      expiryTimer.current = setTimeout(
        () => switchStaff("Session expired — enter your PIN again"),
        delay,
      );
    },
    [clearExpiry, switchStaff],
  );

  const loadRoster = useCallback(async () => {
    const current = identityRef.current;
    if (!current?.deviceCode) {
      setRoster([]);
      return;
    }
		const terminalId = current.terminalId ?? current.deviceCode;
		const credential = current.deviceCredential ?? current.deviceCode;
		if (!terminalId || !credential) { setRoster([]); return; }
    const { staff: online, place, challenge } = await fetchLockScreen(peakUrl, terminalId, credential);
    if (challenge) lockChallenge.current = challenge;
    // The names as Yetu has them now: a till renamed in Yetu shows its new name here (F-252).
    const latest = identityRef.current;
    if (
      latest &&
      ((place.tillName && place.tillName !== latest.terminalName) ||
        (place.propertyName && place.propertyName !== latest.propertyName) ||
        (place.outletName && place.outletName !== latest.outletName))
    ) {
      await persist({
        ...latest,
        terminalName: place.tillName ?? latest.terminalName,
        propertyName: place.propertyName ?? latest.propertyName,
        outletName: place.outletName ?? latest.outletName,
      });
    }
    if(online.length>0){setRoster(online);return}
    const local=await offlineAuthorityRef.current?.staffRoster?.().catch(()=>[]);
    setRoster((local??[]).map(entry=>({fullName:entry.displayName,staffNumber:entry.staffId})));
  }, [peakUrl, persist]);

  // Each refresh asks Yetu for a challenge, a row it writes. The till coming to
  // the front fires focus and visibilitychange together, which sent two at once
  // (18:58:54 and 18:59:04 on 2026-10-20). A refresh asked for while one is with
  // Yetu shares it.
  const rosterInFlight = useRef<Promise<void> | null>(null);
  const refreshRoster = useCallback(() => {
    rosterInFlight.current ??= loadRoster().finally(() => {
      rosterInFlight.current = null;
    });
    return rosterInFlight.current;
  }, [loadRoster]);

  useEffect(() => {
    if (phase !== "locked") return;
    void refreshRoster();
    // Staff added or given a PIN while the till waits here appear without a restart (F-227).
    const again = () => {
      if (document.visibilityState !== "hidden") void refreshRoster();
    };
    const timer = window.setInterval(again, ROSTER_REFRESH_SECONDS * 1000);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [phase, refreshRoster]);

  /**
   * Asks Yetu for the till's sign-in kit and installs it (Plan C). A kit Yetu
   * refuses to give for a revoked till (401) is cleared: nobody is then signed
   * in on the till's own check. Any other failure (no network, an older Yetu
   * without the kit, one that signs no kits) keeps the kit the till has. One
   * fetch at a time; one asked for meanwhile runs once more after it, so a
   * change Yetu announced during a fetch is never missed.
   */
  /** How this till proves itself to Yetu: at a sign-in, and for its sign-in kit. */
  const deviceProof = useCallback(
    async (current: DeviceIdentityRecord) => {
      if (!current.privateKeyPkcs8) {
        authorityRef.current ??= await loadNativeDeviceAuthority();
      }
      return {
        baseUrl: peakUrl,
        deviceCode: current.deviceCode,
        terminalId: current.terminalId ?? current.deviceCode,
        deviceCredential: current.deviceCredential ?? current.deviceCode,
        privateKeyPkcs8: current.privateKeyPkcs8,
        signChallenge: current.privateKeyPkcs8 ? undefined : authorityRef.current?.signChallenge,
        previouslyApproved: current.approved === true,
      };
    },
    [peakUrl],
  );

  const kitInFlight = useRef<Promise<void> | null>(null);
  const kitAgain = useRef(false);
  const fetchKit = useCallback(async () => {
    const kit = signInKitRef.current;
    const current = identityRef.current;
    const terminalId = current?.terminalId ?? current?.deviceCode;
    const credential = current?.deviceCredential ?? current?.deviceCode;
    if (!kit || !current?.approved || !terminalId || !credential) return;
    const startedAt = Date.now();
    try {
      // The credential alone is not enough: each fetch proves the device key with a fresh signed challenge.
      const proof = await deviceProof(current);
      const fetched = await fetchSignInKit(kit, { baseUrl: peakUrl, terminalId, deviceCredential: credential }, yetuFetch, () =>
        proveDeviceKey(proof),
      );
      if (fetched.kind === "not-paired") {
        await kit.clear();
        keptSessions.current.clear();
        return;
      }
      // Installed, or refused as old or untrusted: either way the till keeps a kit it can trust.
      const installed = await kit.install(fetched.kit);
      // A kit asked for after Yetu last named the place knows that place too.
      if (installed.kind === "installed" && rememberedPlaceSince.current !== null && startedAt >= rememberedPlaceSince.current) {
        rememberedPlaceSince.current = null;
      }
    } catch {
      // The kit the till has stays.
    }
  }, [deviceProof, peakUrl]);
  const refreshKit = useCallback((): Promise<void> => {
    if (kitInFlight.current) {
      kitAgain.current = true;
      return kitInFlight.current;
    }
    const run = async () => {
      do {
        kitAgain.current = false;
        await fetchKit();
      } while (kitAgain.current);
    };
    kitInFlight.current = run().finally(() => {
      kitInFlight.current = null;
    });
    return kitInFlight.current;
  }, [fetchKit]);

  // And as soon as Yetu says the list changed (owner, 2026-10-25). Plan C:
  // also while somebody is signed in, so the kit follows the office (a person
  // removed, a new PIN) at once. The refresh above remains the fallback.
  const streamTerminalId = identity?.terminalId ?? identity?.deviceCode;
  const streamCredential = identity?.deviceCredential ?? identity?.deviceCode;
  const tillUp = (phase === "locked" || phase === "ready") && Boolean(identity?.approved && streamTerminalId && streamCredential);
  useEffect(() => {
    if (!tillUp || !streamTerminalId || !streamCredential) return;
    const controller = new AbortController();
    void followRosterStream({
      baseUrl: peakUrl,
      terminalId: streamTerminalId,
      deviceCredential: streamCredential,
      onRoster: () => {
        void refreshRoster();
        void refreshKit();
      },
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [peakUrl, refreshKit, refreshRoster, streamCredential, streamTerminalId, tillUp]);

  // The kit at each start of the till, and every SIGN_IN_KIT_REFRESH_MS while it runs.
  useEffect(() => {
    if (!tillUp) return;
    void refreshKit();
    const timer = window.setInterval(() => void refreshKit(), SIGN_IN_KIT_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refreshKit, tillUp]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const storedUrl = skipUrlSetup ? (baseUrl ?? (await loadPeakApiUrl())) : await loadPeakApiUrl();
      if (!skipUrlSetup && !storedUrl) {
        if (!cancelled) setPhase("needs-url");
        return;
      }
      if (storedUrl && !cancelled) setApiUrl(storedUrl);

      let record = await loadDeviceIdentity(store);
      if (!record) {
        if (store) {
          record = await generateDeviceKeyPair();
        } else {
          authorityRef.current ??= await loadNativeDeviceAuthority();
          record = await authorityRef.current.ensureIdentity();
        }
        await saveDeviceIdentity(record, store);
      }
      if (cancelled) return;
      await refreshKeyStorageStatus();
      if (cancelled) return;
      setIdentity(record);
      if (record.approved && (record.terminalId || record.deviceCode) && (record.deviceCredential || record.deviceCode)) {
        if (!store) {
          try {
            signInKitRef.current ??= await loadNativeSignInKit();
          } catch {
            // No kit: every sign-in goes to Yetu, as before Plan C.
          }
          try {
            offlineAuthorityRef.current ??= await loadNativeOfflineAuthority();
            setOfflineEligibility(
              await offlineAuthorityRef.current.eligibilityStatus(),
            );
          } catch {
            setOfflineEligibility({ state: "STORAGE_UNHEALTHY" });
          }
        }
        setPhase("locked");
        return;
      }
      if (
        record.pairing &&
        record.pairing.claimToken &&
        record.deviceCredential &&
        Date.parse(record.pairing.expiresAt) > Date.now()
      ) {
        setPhase("waiting");
        return;
      }
      if (!record.approved && (record.pairing || record.deviceCredential)) {
        record = {
          privateKeyPkcs8: record.privateKeyPkcs8,
          publicKeySpki: record.publicKeySpki,
          publicKey: record.publicKey,
          approved: false,
        };
        await saveDeviceIdentity(record, store);
        identityRef.current = record;
        setIdentity(record);
      }
      setPhase("unpaired");
    })();
    return () => {
      cancelled = true;
      clearExpiry();
    };
  }, [store, clearExpiry, skipUrlSetup, baseUrl, refreshKeyStorageStatus]);

  const saveApiUrl = useCallback(
    async (url: string) => {
      setError(null);
      try {
        const saved = await savePeakApiUrl(url);
        setApiUrl(saved);
        let record = identityRef.current ?? (await loadDeviceIdentity(store));
        if (!record) {
          if (store) {
            record = await generateDeviceKeyPair();
          } else {
            authorityRef.current ??= await loadNativeDeviceAuthority();
            record = await authorityRef.current.ensureIdentity();
          }
          await persist(record);
        } else {
          setIdentity(record);
        }
        setPhase("unpaired");
      } catch (err) {
        setError(humanDeviceError(err));
        throw err;
      }
    },
    [persist, store],
  );

  const startPairing = useCallback(async () => {
    const current = identityRef.current;
    if (!current) return;
    setError(null);
    try {
      const deviceCredential = generateDeviceCredential();
      const credentialHash = await deviceCredentialDigest(deviceCredential);
      const issued = await requestPairing(
        peakUrl,
        current.publicKey ?? rawPublicKeyB64Url(current.publicKeySpki ?? ""),
        credentialHash,
      );
      await persist({
        ...current,
        deviceCode: undefined,
        terminalId: undefined,
        ...NO_PLACE,
        deviceCredential,
        approved: false,
        pairing: {
          pairingRequestId: issued.pairingRequestId,
          pairingCode: issued.pairingCode,
          claimToken: issued.claimToken,
          fingerprint: issued.fingerprint,
          expiresAt: issued.expiresAt,
          qrPayload: issued.qrPayload ?? `YETU-POS:1:${issued.pairingCode}`,
        },
      });
      setPhase("waiting");
    } catch (err) {
      setError(humanDeviceError(err));
    }
  }, [peakUrl, persist]);

  const markApproved = useCallback(
    async (terminalId: string, binding?: TerminalBinding, mode?: string) => {
      const current = identityRef.current;
      if (!current?.deviceCredential) return;
      if (binding) {
        offlineAuthorityRef.current ??= await loadNativeOfflineAuthority();
        await offlineAuthorityRef.current.bindTerminal(binding);
        signInKitRef.current ??= await loadNativeSignInKit().catch(() => null);
        setOfflineEligibility(
          await offlineAuthorityRef.current.eligibilityStatus(),
        );
      }
      await persist({
        ...current,
        deviceCode: terminalId,
        terminalId,
        approved: true,
        mode: mode?.trim() || current.mode || "POS",
        pairing: undefined,
      });
      setPhase("locked");
    },
    [persist],
  );

  const continueAfterApproval = useCallback(async () => {
    const current = identityRef.current;
    const pairing = current?.pairing;
    if (!current || !pairing?.pairingRequestId || !pairing.claimToken || !current.deviceCredential) {
      setError("Not approved yet. Ask a manager to enter this pairing code.");
      return;
    }
    setError(null);
    try {
      const status = await getPairingStatus(
        peakUrl,
        pairing.pairingRequestId,
        pairing.claimToken,
      );
      if (status.status === "CONSUMED" && status.terminalId) {
        await markApproved(status.terminalId, status.offlineAuthority, status.mode);
        return;
      }
      if (status.status === "PENDING") {
        setPhase("waiting");
        return;
      }
      await persist({
        ...current,
        approved: false,
        pairing: undefined,
        deviceCredential: undefined,
        terminalId: undefined,
        deviceCode: undefined,
        ...NO_PLACE,
      });
      setPhase("unpaired");
      setError(status.status === "REJECTED"
        ? "This pairing was denied. Generate a new code."
        : "This code expired. Generate a new one.");
    } catch (err) {
      setError(humanDeviceError(err));
    }
  }, [markApproved, peakUrl, persist]);

  /** The till is no longer this pairing's: nobody it knew signs in on its own check or with a kept session. */
  const forgetPairedPeople = useCallback(() => {
    keptSessions.current.clear();
    lockChallenge.current = null;
    rememberedPlaceSince.current = null;
    void signInKitRef.current?.clear().catch(() => undefined);
  }, []);

  const resetPairing = useCallback(async () => {
    const current = identityRef.current;
    if (!current) return;
    clearStaffAuthority();
    forgetPairedPeople();
    await persist({
      privateKeyPkcs8: current.privateKeyPkcs8,
      publicKeySpki: current.publicKeySpki,
      publicKey: current.publicKey,
      approved: false,
    });
    setRoster([]);
    setError(null);
    setPhase("unpaired");
  }, [clearStaffAuthority, forgetPairedPeople, persist]);

  useEffect(() => {
    if (phase !== "waiting") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();

    const tick = async () => {
      if (cancelled) return;
      const pairing = identityRef.current?.pairing;
      if (!pairing?.pairingRequestId || !pairing.claimToken) {
        setPhase("unpaired");
        return;
      }
      if (Date.parse(pairing.expiresAt) <= Date.now()) {
        await resetPairing();
        if (!cancelled) setError("This code expired. Generate a new one.");
        return;
      }
      try {
        await continueAfterApproval();
      } catch (err) {
        if (!cancelled) setError(humanDeviceError(err));
      }
      if (!cancelled && identityRef.current?.pairing) {
        timer = setTimeout(() => void tick(), pairingPollDelay(Date.now() - startedAt));
      }
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [continueAfterApproval, phase, resetPairing]);

  // Presence for Hospitality Web connectivity badges — device credential only.
  // Failures are best-effort: a mocked or flaky heartbeat must never tear down
  // a valid pairing or mid-PIN session. Revocation still surfaces on the next
  // challenge / unlock attempt.
  useEffect(() => {
    if (phase !== "locked" && phase !== "ready") return;
    const terminalId = identity?.terminalId ?? identity?.deviceCode;
    const credential = identity?.deviceCredential ?? identity?.deviceCode;
    if (!identity?.approved || !terminalId || !credential) return;
    let cancelled = false;

    const beat = async () => {
      if (cancelled) return;
      try {
        await sendHeartbeat(peakUrl, terminalId, credential);
      } catch {
        // Best-effort presence only.
      }
    };

    void beat();
    const id = setInterval(() => void beat(), HEARTBEAT_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [
    identity?.approved,
    identity?.deviceCode,
    identity?.deviceCredential,
    identity?.terminalId,
    peakUrl,
    phase,
  ]);

  const prepareOffline = useCallback(async () => {
    const current = getOperationalSession();
    const core = localPosCoreRef.current;
    // Only with Yetu's session: not while it is still on its way, nor for offline cash.
    if (!current?.token || !core) return;
    try {
      await prepareOfflineStart(peakUrl, current, {
        installTrustKeyset: () => core.retrySync(peakUrl, current.token),
        installOfflineBootstrap: (terminalId, propertyId, outletId, bootstrap) => core.installBootstrap(terminalId, propertyId, outletId, bootstrap),
      });
      if (offlineAuthorityRef.current) setOfflineEligibility(await offlineAuthorityRef.current.eligibilityStatus(current.staffId));
    } catch (err) {
      // Yetu ended the session (401): signed out like any request's 401. Otherwise best effort.
      if (err instanceof SessionExpiredError) sessionEndedByYetu(current);
    }
  }, [peakUrl]);

  /**
   * Gets this till ready to sell offline for the person just signed in: its
   * offline keys, lease and signed menu, then their PIN checked against the
   * till's own copy. Best effort, behind the open till: a till can be online
   * only (no shift open yet, a moment's lost connection, or a business that
   * never needs offline), and nothing here may undo a sign-in Yetu accepted.
   */
  /** The lease's PIN check for one sign-in attempt, made at most once and shared by whoever asks. */
  const leaseCheck = useCallback((authority: OfflineAuthority, attempt: object, staffId: string, pin: string) => {
    let check = leaseChecks.current.get(attempt);
    if (!check) {
      check = authority.authenticateStaff(staffId, pin);
      leaseChecks.current.set(attempt, check);
    }
    return check;
  }, []);

  /** `attempt`: the sign-in attempt this is for (by default `next`, a session made for this attempt alone). */
  const readyForOffline = useCallback(async (next: OperationalSession, ownPin: string, attempt: object = next) => {
    const core = localPosCoreRef.current;
    if (!core) return;
    try {
      const start = await prepareOfflineStart(peakUrl, next, {
        installTrustKeyset: () => core.retrySync(peakUrl, next.token),
        installOfflineBootstrap: (terminalId, propertyId, outletId, bootstrap) => core.installBootstrap(terminalId, propertyId, outletId, bootstrap),
      });
      const authority = offlineAuthorityRef.current;
      const staged = start.offlineAuthorization?.state === "STAGED" || start.offlineAuthorization?.state === "ACTIVE";
      // Only for the person still signed in: someone else may have taken the till meanwhile.
      if (!authority || !staged || getOperationalSession() !== next) return;
      await leaseCheck(authority, attempt, next.staffId, ownPin);
      // Switch may have come while the PIN was being checked: the till's
      // offline user is then cleared again, never left as the person who left.
      if (getOperationalSession() !== next) {
        await authority.clearStaffSession();
        return;
      }
      setOfflineEligibility(await authority.eligibilityStatus(next.staffId));
    } catch (err) {
      // Yetu ended the session (401): signed out like any request's 401.
      // Otherwise the online session stands; offline readiness stays as it was.
      if (err instanceof SessionExpiredError) sessionEndedByYetu(next);
    }
  }, [leaseCheck, peakUrl]);

  /** The lock screen's challenge, once, while it has time left (one round trip after the PIN instead of two). */
  const takeLockChallenge = useCallback((): DeviceChallenge | undefined => {
    const challenge = lockChallenge.current;
    lockChallenge.current = null;
    if (!challenge || Date.parse(challenge.expiresAt) - Date.now() < CHALLENGE_REUSE_MIN_LEFT_MS) return undefined;
    return challenge;
  }, []);

  /** What the till keeps from a session Yetu gave: its names, and where it sells (for the next sign-in on the kit). */
  const rememberPlace = useCallback(
    async (next: OperationalSession) => {
      const latest = identityRef.current;
      // Only a session for this till itself (paired again meanwhile, or Yetu naming another till: nothing kept).
      if (!latest || next.terminalId !== (latest.terminalId ?? latest.deviceCode)) return;
      await persist({
        ...latest,
        approved: true,
        pairing: undefined,
        mode: next.mode ?? latest.mode,
        prepStations: next.prepStations ?? latest.prepStations,
        terminalName: next.terminalName ?? latest.terminalName,
        propertyName: next.propertyName ?? latest.propertyName,
        outletName: next.outletName ?? latest.outletName,
        propertyId: next.propertyId,
        outletId: next.outletId,
        tenantId: next.tenantId,
      });
    },
    [persist],
  );

  /**
   * Opens the till for the person Yetu has just signed in. The till opens once
   * the menu is read (2026-11-05: at Casanova it opened about 11 s after the
   * PIN, waiting for everything else); getting ready for offline with `ownPin`
   * finishes behind it, in readyForOffline. A menu kept from an earlier
   * sign-in is not waited for: it is asked for again behind the open till,
   * with its tag (Plan C). `chosePin`: they chose their PIN just now, so the
   * list loses its "New".
   */
  const enterTill = useCallback(
    async (next: OperationalSession, ownPin: string, chosePin: boolean) => {
      if (!store) {
        offlineAuthorityRef.current ??= await loadNativeOfflineAuthority();
        localPosCoreRef.current ??= await loadLocalPosCore();
      }
      if (hasKeptCatalog(queryClient, next.propertyId, next.outletId)) {
        revalidateCatalog(queryClient);
      } else {
        const bootstrap = await bootstrapOperationalSession(peakUrl, next);
        keepSignInCatalog(queryClient, next.propertyId, next.outletId, bootstrap.catalog as unknown as POSCatalog, {
          etag: bootstrap.catalogEtag,
          permissions: next.permissions,
        });
      }
      try {
        await applyOpsToken(next.token);
      } catch {
        // REST can proceed; the connectivity pill will show if the socket fails.
      }
      setOperationalSession(next);
      setSession(next);
      setServerSessionPending(false);
      keptSessions.current.set(next.staffId, next);
      await rememberPlace(next);
      armExpiry(next);
      setPhase("ready");
      if (chosePin) void refreshRoster();
      // Yetu saw this PIN just now: the kit gets this person's copy of it (and a stale one is replaced).
      void refreshKit();
      void readyForOffline(next, ownPin);
    },
    [applyOpsToken, armExpiry, peakUrl, queryClient, readyForOffline, refreshKit, refreshRoster, rememberPlace, store],
  );

  /** Yetu no longer trusts this till: it forgets its pairing and asks to be paired again. */
  const unpairRevoked = useCallback(
    async (current: DeviceIdentityRecord, err: unknown) => {
      forgetPairedPeople();
      await persist({
        ...current,
        approved: false,
        deviceCode: undefined,
        terminalId: undefined,
        deviceCredential: undefined,
        mode: undefined,
        pairing: undefined,
        ...NO_PLACE,
      });
      setPhase("unpaired");
      setError(humanDeviceError(err));
    },
    [forgetPairedPeople, persist],
  );

  /**
   * Signs a person out because Yetu said so (or did not answer), in words,
   * and asks for the kit again. A kept session Yetu refused is dropped by
   * onSessionTokenRefused, for every 401.
   */
  const signOutWith = useCallback(
    (words: string) => {
      switchStaff(words);
      void refreshKit();
    },
    [refreshKit, switchStaff],
  );

  // A sign-in that ends by itself (Yetu refused a request with 401, or never confirmed it).
  // Yetu's words come only from its problem answer; the till's own reason otherwise.
  useEffect(
    () =>
      onSignInEnded((end) =>
        signOutWith(signedOutWords(end.kind === "no-answer" ? SIGNED_OUT_NO_ANSWER : end.problem)),
      ),
    [signOutWith],
  );

  // Any session Yetu answered 401 for, the till's now or an earlier person's: never reused on switching back.
  useEffect(
    () =>
      onSessionTokenRefused((dead) => {
        if (keptSessions.current.get(dead.staffId)?.token === dead.token) keptSessions.current.delete(dead.staffId);
      }),
    [],
  );

  /**
   * Without Yetu: the person signs in with the till's offline lease, as
   * before Plan C (src-tauri local_store/offline_pin.rs). "opened": the till
   * opened for offline cash; "refused": the screen says why; "unavailable":
   * the till has no offline lease store to ask.
   */
  const signInOffline = useCallback(
    async (
      current: DeviceIdentityRecord,
      staffId: string,
      pin: string,
      stillWanted: () => boolean,
      attempt?: object,
    ): Promise<"opened" | "refused" | "unavailable"> => {
      const authority = offlineAuthorityRef.current;
      if (!authority) return "unavailable";
      try {
        // For a sign-in already open (a kept session), the one lease check that attempt gets.
        const local = await (attempt ? leaseCheck(authority, attempt, staffId, pin) : authority.authenticateStaff(staffId, pin));
        const eligibility = await authority.eligibilityStatus(staffId);
        setOfflineEligibility(eligibility);
        if (!stillWanted()) {
          // Someone else has the till now: the lease's user is cleared, never left as the person who left.
          await authority.clearStaffSession();
          return "refused";
        }
        if (local.state === "AUTHENTICATED" && local.staffId && local.terminalId && local.propertyId && local.outletId && local.expiresAtMs) {
          const offlineSession: OperationalSession = {
            token: "",
            expiresAt: new Date(local.expiresAtMs).toISOString(),
            tenantId: "offline-local",
            propertyId: local.propertyId,
            outletId: local.outletId,
            terminalId: local.terminalId,
            staffId: local.staffId,
            assurance: "RESTRICTED",
            mode: "offline-cash",
            terminalName: current.terminalName,
            propertyName: current.propertyName,
            outletName: current.outletName,
            capabilities: ["CORE", "POS"],
            permissions: local.permissions ?? [],
          };
          // Requests held for this person's pending sign-in are dropped, saying the till now takes cash offline.
          moveToOfflineCash(offlineSession);
          setSession(offlineSession);
          setServerSessionPending(false);
          armExpiry(offlineSession);
          setPhase("ready");
          return "opened";
        }
        if (local.state === "LOCKED") {
          setError("Offline PIN locked. Reconnect to Peak or wait before retrying.");
        } else if (local.state === "DENIED") {
          setError("That staff number or offline PIN was not accepted.");
        } else {
          setError(offlineEligibilityMessage(eligibility.state));
        }
        return "refused";
      } catch {
        setOfflineEligibility({ state: "STORAGE_UNHEALTHY" });
        return "unavailable";
      }
    },
    [armExpiry, leaseCheck],
  );

  /**
   * Signs the person in with Yetu first, as before Plan C: for a setup code,
   * a PIN the kit has no copy of, a till without a kit, and a PIN the kit
   * refused while Yetu can be reached (a stale kit; Yetu counts the wrong
   * ones). `whenOffline`: what to do when Yetu cannot be reached; the
   * offline lease ("lease"), or the kit's own words when the kit has already
   * counted this PIN (one count for one guess: never the lease as well).
   */
  const signInWithYetu = useCallback(
    async (
      current: DeviceIdentityRecord,
      staffNumber: string,
      pin: string,
      newPin: string | undefined,
      whenOffline: "lease" | (() => void),
    ): Promise<UnlockOutcome | undefined> => {
      try {
        const next = await createStaffSession({
          ...(await deviceProof(current)),
          challenge: takeLockChallenge(),
          staffNumber,
          pin,
          newPin,
        });
        // Offline the person signs in with their own PIN, never a spent setup code.
        await enterTill(next, newPin ?? pin, Boolean(newPin));
        return undefined;
      } catch (err) {
        clearStaffAuthority();
        if (err instanceof StaffPinSetupRequiredError) return { next: "choose-pin" };
        if (err instanceof StaffNewPinRefusedError) return { next: "choose-again", words: err.words };
        if (err instanceof DeviceRevokedError) {
          await unpairRevoked(current, err);
          return undefined;
        }
        if (err instanceof DeviceNotApprovedError) {
          setPhase("waiting");
          setError(humanDeviceError(err));
          return undefined;
        }
        if (err instanceof StaffLoginRateLimitedError) {
          // Yetu limits attempts from this address: wait as long as it asked. Not a lost connection,
          // so never the offline sign-in.
          setSignInHeldUntil(Date.now() + err.retryAfterSeconds * 1000);
          setError(humanDeviceError(err));
          return undefined;
        }
        if (
          err instanceof StaffLoginRejectedError ||
          err instanceof StaffSetupCodeExpiredError ||
          err instanceof SessionExpiredError
        ) {
          setError(err instanceof SessionExpiredError
            ? "Session expired — enter your PIN again"
            : humanDeviceError(err));
          return undefined;
        }
        if (isDeviceNetworkFailure(err)) {
          if (whenOffline !== "lease") {
            whenOffline();
            return undefined;
          }
          if ((await signInOffline(current, staffNumber.trim(), pin, () => true)) !== "unavailable") return undefined;
        }
        setError(humanDeviceError(err));
        return undefined;
      }
    },
    [clearStaffAuthority, deviceProof, enterTill, signInOffline, takeLockChallenge, unpairRevoked],
  );

  /**
   * Behind a till opened on the kit: Yetu's session for the person, in one
   * round trip (the lock screen's challenge). Yetu's answer goes only to the
   * sign-in it was asked for (confirmPendingSignIn). A refusal signs the
   * person out at once in Yetu's words, and the requests they made meanwhile
   * are dropped, never sent.
   */
  const confirmBehind = useCallback(
    async (current: DeviceIdentityRecord, pending: PendingSignIn, provisional: OperationalSession, pin: string) => {
      const stillPending = () => isPendingSignIn(provisional);
      try {
        const server = await createStaffSession({
          ...(await deviceProof(current)),
          challenge: takeLockChallenge(),
          staffNumber: provisional.staffId,
          pin,
        });
        if (server.propertyId !== provisional.propertyId || server.outletId !== provisional.outletId) {
          // The till sells somewhere else now: Yetu's place from now on, a fresh start for the person,
          // and no session kept from the old place.
          keptSessions.current.clear();
          rememberedPlaceSince.current = Date.now();
          await rememberPlace(server);
          if (stillPending()) signOutWith(signedOutWords("this till now sells somewhere else. Enter your PIN again."));
          return;
        }
        if (!confirmPendingSignIn(pending, server)) {
          // They switched away meanwhile: their own session is kept for when they switch back, never given to anyone else.
          if (server.staffId === provisional.staffId) keptSessions.current.set(server.staffId, server);
          else if (stillPending()) signOutWith(signedOutWords({}));
          return;
        }
        keptSessions.current.set(provisional.staffId, provisional);
        setSession(provisional);
        setServerSessionPending(false);
        armExpiry(provisional);
        void applyOpsToken(provisional.token).catch(() => undefined);
        void rememberPlace(provisional).catch(() => undefined);
        void readyForOffline(provisional, pin);
      } catch (err) {
        // Someone else has the till now (or the person left): nothing of theirs to sign out.
        if (!stillPending()) return;
        if (err instanceof DeviceRevokedError) {
          clearStaffAuthority();
          await unpairRevoked(current, err);
          return;
        }
        if (isDeviceNetworkFailure(err)) {
          // The kit cannot sell offline: offline cash still needs the till's offline lease.
          const offline = await signInOffline(current, provisional.staffId, pin, stillPending);
          if (offline === "opened" || !stillPending()) return;
          clearStaffAuthority();
          setPhase("locked");
          if (offline === "unavailable") setError(humanDeviceError(err));
          return;
        }
        if (err instanceof StaffLoginRateLimitedError) {
          setSignInHeldUntil(Date.now() + err.retryAfterSeconds * 1000);
          signOutWith(signedOutWords(SIGNED_OUT_TOO_MANY));
          return;
        }
        signOutWith(signedOutWords(err instanceof StaffLoginRejectedError ? (err.problem ?? { code: "POS_PIN_UNAUTHORIZED" }) : {}));
      }
    },
    [applyOpsToken, armExpiry, clearStaffAuthority, deviceProof, readyForOffline, rememberPlace, signInOffline, signOutWith, takeLockChallenge, unpairRevoked],
  );

  /**
   * Switched back on a kept session, with no network wait: one read behind
   * the open till tells whether Yetu can be reached. A 401 there signs the
   * person out like any other (the session is dropped). Without Yetu the
   * kept session can't sell, so the person carries on with the till's
   * offline lease, as they would have before Plan C; the kit said yes to
   * the PIN, so this is that PIN's one offline check, not a second count.
   */
  const checkKeptOnline = useCallback(
    async (current: DeviceIdentityRecord, kept: OperationalSession, pin: string, attempt: object) => {
      const stillKept = () => getOperationalSession() === kept;
      let unreachable: unknown = null;
      try {
        const answer = await createPosApi().getCurrentShift();
        if (answer.response.status >= 500) unreachable = new Error(`HTTP ${answer.response.status}`);
      } catch (err) {
        if (isDeviceNetworkFailure(err)) unreachable = err;
      }
      if (!unreachable || !stillKept()) return;
      const offline = await signInOffline(current, kept.staffId, pin, stillKept, attempt);
      if (offline === "opened" || !stillKept()) return;
      clearStaffAuthority();
      setPhase("locked");
      if (offline === "unavailable") setError(humanDeviceError(unreachable));
    },
    [clearStaffAuthority, signInOffline],
  );

  /**
   * The PIN checked on the till said yes (Plan C): the till opens at once, on
   * the kit's permissions and names, the place the kit names (else the one
   * the till remembers), and the menu it holds. Switching back to someone
   * whose own Yetu session is still good, for this till and this place, uses
   * it with no network wait; anyone else's session is made behind the open
   * till (confirmBehind).
   */
  const openOnTheTill = useCallback(
    (current: DeviceIdentityRecord, ok: Extract<SignInResult, { kind: "ok" }>, pin: string, place: TillPlaceIds) => {
      const staffId = ok.staff.staffId;
      const terminalId = current.terminalId ?? current.deviceCode ?? "";
      const kept = keptSessions.current.get(staffId);
      if (
        kept &&
        Date.parse(kept.expiresAt) - Date.now() >= KEPT_SESSION_MIN_LEFT_MS &&
        Date.now() - (sessionLastUsedAt(kept) ?? 0) < KEPT_SESSION_IDLE_MS &&
        kept.terminalId === terminalId &&
        kept.propertyId === place.propertyId &&
        kept.outletId === place.outletId
      ) {
        setOperationalSession(kept);
        setSession(kept);
        setServerSessionPending(false);
        armExpiry(kept);
        revalidateCatalog(queryClient);
        setPhase("ready");
        void applyOpsToken(kept.token).catch(() => undefined);
        // This switch back is its own attempt: one lease check between the two paths that may want it.
        const attempt = {};
        void readyForOffline(kept, pin, attempt);
        void checkKeptOnline(current, kept, pin, attempt);
        return;
      }
      keptSessions.current.delete(staffId);
      const provisional: OperationalSession = {
        token: "",
        // Until Yetu's session comes; the sign-in ends if it has not come by then.
        expiresAt: new Date(Date.now() + SERVER_SESSION_WAIT_MS).toISOString(),
        tenantId: place.tenantId,
        propertyId: place.propertyId,
        outletId: place.outletId,
        terminalId,
        staffId,
        assurance: "RESTRICTED",
        mode: ok.terminal.mode || current.mode,
        prepStations: stringList(ok.terminal.prepStations) ?? current.prepStations,
        terminalName: ok.terminal.terminalName || current.terminalName,
        propertyName: ok.terminal.propertyName || current.propertyName,
        outletName: ok.terminal.outletName || current.outletName,
        capabilities: stringList(ok.terminal.capabilities) ?? [],
        permissions: [...ok.staff.permissions],
      };
      const pending = beginPendingSignIn(provisional);
      setSession(provisional);
      setServerSessionPending(true);
      revalidateCatalog(queryClient);
      setPhase("ready");
      void confirmBehind(current, pending, provisional, pin);
    },
    [applyOpsToken, armExpiry, checkKeptOnline, confirmBehind, queryClient, readyForOffline],
  );

  const unlock = useCallback(
    async (staffNumber: string, pin: string, newPin?: string): Promise<UnlockOutcome | undefined> => {
      const current = identityRef.current;
		if (!current || !(current.terminalId || current.deviceCode) || !(current.deviceCredential || current.deviceCode)) return undefined;
      clearStaffAuthority();
      setError(null);
      const kit = signInKitRef.current;
      if (!newPin && kit) {
        let check: SignInResult;
        try {
          check = await kit.verify(staffNumber.trim(), pin);
        } catch {
          check = { kind: "unknown" };
        }
        if (check.kind === "ok") {
          // Where the till sells: the kit says (fbc-peak Task 2), else the till remembers it from a Yetu session.
          // Just after Yetu named a new place, that place wins until a newer kit knows it too.
          const yetuFirst = rememberedPlaceSince.current !== null;
          const pick = (kit?: string, kept?: string) => (yetuFirst ? (kept ?? kit) : (kit ?? kept));
          const propertyId = pick(check.terminal.propertyId, current.propertyId);
          const outletId = pick(check.terminal.outletId, current.outletId);
          if (propertyId && outletId) {
            openOnTheTill(current, check, pin, { propertyId, outletId, tenantId: pick(check.terminal.tenantId, current.tenantId) ?? "" });
            return undefined;
          }
          // An older Yetu's kit and a till that has never had a session here: Yetu first, once.
          return signInWithYetu(current, staffNumber, pin, undefined, "lease");
        }
        if (check.kind === "wrong" || check.kind === "locked") {
          // Online Yetu decides, and counts it (a stale kit, a new PIN from another till).
          // Offline the kit's own count stands, and is the only one.
          const refused = check;
          return signInWithYetu(current, staffNumber, pin, undefined, () =>
            setError(refused.kind === "wrong" ? kitPinRejectedWords(refused.attemptsLeft) : kitPinLockedWords(refused.untilMs, Date.now())),
          );
        }
      }
      return signInWithYetu(current, staffNumber, pin, newPin, "lease");
    },
    [clearStaffAuthority, openOnTheTill, signInWithYetu],
  );

  const resetPin = useCallback(
    async (staffNumber: string, newPin: string): Promise<UnlockOutcome | undefined> => {
      const current = identityRef.current;
      if (!current || !(current.terminalId || current.deviceCode) || !(current.deviceCredential || current.deviceCode)) return undefined;
      clearStaffAuthority();
      setError(null);
      try {
        if (!current.privateKeyPkcs8) {
          authorityRef.current ??= await loadNativeDeviceAuthority();
        }
        const next = await resetStaffPin({
          baseUrl: peakUrl,
          deviceCode: current.deviceCode,
          terminalId: current.terminalId ?? current.deviceCode,
          deviceCredential: current.deviceCredential ?? current.deviceCode,
          privateKeyPkcs8: current.privateKeyPkcs8,
          signChallenge: current.privateKeyPkcs8 ? undefined : authorityRef.current?.signChallenge,
          previouslyApproved: current.approved === true,
          staffNumber,
          newPin,
        });
        await enterTill(next, newPin, true);
        setNotice(PIN_RESET_DONE);
        return undefined;
      } catch (err) {
        clearStaffAuthority();
        if (err instanceof StaffNewPinRefusedError) return { next: "choose-again", words: err.words };
        if (err instanceof PinResetRefusedError) return { next: "reset-refused", words: err.words };
        if (err instanceof StaffLoginRateLimitedError) {
          setSignInHeldUntil(Date.now() + err.retryAfterSeconds * 1000);
          setError(humanDeviceError(err));
          return undefined;
        }
        // A new PIN is Yetu's to give: never offline.
        setError(isDeviceNetworkFailure(err) ? PIN_RESET_NEEDS_INTERNET : humanDeviceError(err));
        return undefined;
      }
    },
    [clearStaffAuthority, enterTill, peakUrl],
  );

  const readyForOfflineWith = useCallback(
    async (pin: string) => {
      // A new PIN (Change my PIN): Yetu made its till copy, so the kit gets it.
      void refreshKit();
      const current = getOperationalSession();
      // A new PIN is a new attempt: its own lease check, never the one made with the old PIN at sign-in.
      if (current?.token) await readyForOffline(current, pin, {});
    },
    [readyForOffline, refreshKit],
  );
  const showNotice = useCallback((words: string) => setNotice(words), []);
  const clearNotice = useCallback(() => setNotice(null), []);

  const value = useMemo<DeviceSessionValue>(
    () => ({
      phase,
      shell: shellStateOf(phase),
      identity,
      session,
      serverSessionPending,
      error,
      saveApiUrl,
      startPairing,
      continueAfterApproval,
      resetPairing,
      unlock,
      switchStaff,
      keyStorageWarning,
      roster,
      refreshRoster,
      prepareOffline,
      offlineEligibility,
      signInHeldUntil,
      resetPin,
      readyForOfflineWith,
      notice,
      showNotice,
      clearNotice,
    }),
    [
      phase,
      identity,
      session,
      serverSessionPending,
      error,
      saveApiUrl,
      startPairing,
      continueAfterApproval,
      resetPairing,
      unlock,
      switchStaff,
      keyStorageWarning,
      roster,
      refreshRoster,
      prepareOffline,
      offlineEligibility,
      signInHeldUntil,
      resetPin,
      readyForOfflineWith,
      notice,
      showNotice,
      clearNotice,
    ],
  );

  return (
    <DeviceSessionContext.Provider value={value}>{children}</DeviceSessionContext.Provider>
  );
}

/** A new PIN set at the lock screen: said once the till opens. Yetu tells the leaders as it sets it. */
export const PIN_RESET_DONE = "Your new PIN is set. The owner and General Manager have been told.";

/** A new PIN at the lock screen without internet. */
export const PIN_RESET_NEEDS_INTERNET = "Setting a new PIN needs the internet. Connect the till, then try again.";

/** Where a till sells, for a session opened on the kit. */
interface TillPlaceIds {
  propertyId: string;
  outletId: string;
  tenantId: string;
}

/** A till that is no longer paired forgets where it sold. */
const NO_PLACE = { propertyId: undefined, outletId: undefined, tenantId: undefined } as const;

/** A list of strings from the kit's terminal (Yetu's JSON), or nothing when it sent none. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function offlineEligibilityMessage(state: OfflineEligibilityStatus["state"]): string {
  if (state === "CATALOG_REQUIRED") {
    return "Offline selling is not ready: reconnect to certify this terminal's catalog.";
  }
  if (state === "LEASE_EXPIRED" || state === "LEASE_NOT_YET_VALID") {
    return "Offline authorization is not valid. Reconnect to Peak.";
  }
  if (state === "DEVICE_REVOKED") return "This register is no longer trusted. Pair it again.";
  if (state === "CLOCK_ROLLBACK") {
    return "Offline access is locked because this terminal's clock changed.";
  }
  if (state === "SHIFT_REQUIRED" || state === "SHIFT_MISMATCH") {
    return "Offline access requires the authorized open shift.";
  }
  if (state === "LIMIT_EXHAUSTED") return "This terminal's offline limit has been reached.";
  if (state === "ELIGIBLE") {
    return "Offline authority verified. Local selling will resume when its transaction workspace is available.";
  }
  return "Offline selling is not authorized on this terminal. Reconnect to Peak.";
}

export function useDeviceSession(): DeviceSessionValue {
  const value = useContext(DeviceSessionContext);
  if (!value) {
    throw new Error("useDeviceSession must be used within DeviceSessionProvider");
  }
  return value;
}

export function useDeviceSessionOptional(): DeviceSessionValue | null {
  return useContext(DeviceSessionContext);
}
