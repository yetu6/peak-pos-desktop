export interface PairingRecord {
  pairingRequestId: string;
  pairingCode: string;
  claimToken: string;
  fingerprint: string;
  expiresAt: string;
  qrPayload?: string;
}

export interface DeviceIdentityRecord {
  /** Test/browser compatibility only. Production Tauri never returns this field. */
  privateKeyPkcs8?: string;
  publicKeySpki?: string;
  /** Raw Ed25519 public key returned by the Rust device authority. */
  publicKey?: string;
  deviceCode?: string;
  approved?: boolean;
  pairing?: PairingRecord;
  mode?: string;
  /** Pass 4: stations this KDS shows. Empty = all stations. */
  prepStations?: string[];
  terminalName?: string;
  /** The hotel and the outlet as Yetu last named them (F-252), for the lock screen. */
  propertyName?: string;
  outletName?: string;
	terminalId?: string;
	deviceCredential?: string;
  /**
   * Where this till sells, as Yetu's last session here said (Plan C): the
   * sign-in kit names the people, not the place, so a till that has signed
   * somebody in before can open for the next person on its own check.
   */
  propertyId?: string;
  outletId?: string;
  tenantId?: string;
}

export interface SecretStore {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}

export interface DeviceKeyStorageStatus {
  hardwareBacked: boolean;
  backend: string;
  warning: string | null;
}

const LOCAL_KEY = "peak-pos-device-identity";

export function localStorageSecretStore(
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): SecretStore {
  return {
    async load() {
      return storage.getItem(LOCAL_KEY);
    },
    async save(value: string) {
      storage.setItem(LOCAL_KEY, value);
    },
  };
}

function tauriAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function defaultStore(): Promise<SecretStore> {
  if (tauriAvailable()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return {
      async load() {
        return invoke<string>("load_device_identity_public");
      },
      async save(value: string) {
        await invoke("save_device_identity_public", { payload: value });
      },
    };
  }
  return localStorageSecretStore();
}

/** Device key, pairing proof, terminal credential and cached labels. Never an ops_ token. */
export function persistableIdentity(record: DeviceIdentityRecord): DeviceIdentityRecord {
  return {
    privateKeyPkcs8: record.privateKeyPkcs8,
    publicKeySpki: record.publicKeySpki,
    publicKey: record.publicKey,
    deviceCode: record.deviceCode,
    approved: record.approved,
    pairing: record.approved ? undefined : record.pairing,
    mode: record.mode,
    terminalName: record.terminalName,
    propertyName: record.propertyName,
    outletName: record.outletName,
	terminalId: record.terminalId,
	deviceCredential: record.deviceCredential,
    propertyId: record.propertyId,
    outletId: record.outletId,
    tenantId: record.tenantId,
  };
}

export async function loadDeviceIdentity(
  store?: SecretStore,
): Promise<DeviceIdentityRecord | null> {
  const resolved = store ?? (await defaultStore());
  const raw = await resolved.load();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DeviceIdentityRecord & { token?: string };
    if ((!parsed.privateKeyPkcs8 || !parsed.publicKeySpki) && !parsed.publicKey) return null;
    return persistableIdentity(parsed);
  } catch {
    return null;
  }
}

export async function saveDeviceIdentity(
  record: DeviceIdentityRecord,
  store?: SecretStore,
): Promise<void> {
  const resolved = store ?? (await defaultStore());
  await resolved.save(JSON.stringify(persistableIdentity(record)));
}

/**
 * Tauri reports whether the OS keychain holds the private key. Browser/dev
 * has no keychain command; callers must treat a missing status as unknown,
 * not as hardware-backed.
 */
export async function loadDeviceKeyStorageStatus(): Promise<DeviceKeyStorageStatus | null> {
  if (!tauriAvailable()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DeviceKeyStorageStatus>("device_key_storage_status");
}
