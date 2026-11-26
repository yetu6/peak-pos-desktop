import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DeviceSessionProvider, useDeviceSession } from "./auth/DeviceSessionProvider";
import { AccessFrame } from "./access/AccessLayout";
import { IdleLockOverlay } from "./components/IdleLockOverlay";
import { KeyStorageBanner } from "./components/KeyStorageBanner";
import { PrinterProblemBanner } from "./components/PrinterProblemBanner";
import { TestBusinessBanner } from "./components/TestBusinessBanner";
import { UpdaterBanner } from "./components/UpdaterBanner";
import { UpdaterProvider } from "./components/UpdaterProvider";
import { ActiveOrders } from "./pages/ActiveOrders";
import { Kitchen } from "./pages/Kitchen";
import { Manager } from "./pages/Manager";
import { NewOrder } from "./pages/NewOrder";
import { OfflineNewOrder } from "./pages/OfflineNewOrder";
import { OpenShiftScreen } from "./pages/OpenShiftScreen";
import { PairingScreen } from "./pages/PairingScreen";
import { PinUnlock } from "./pages/PinUnlock";
import { SetupScreen } from "./pages/SetupScreen";
import { Splash } from "./pages/Splash";
import { Diagnostics } from "./pages/Diagnostics";
import { RealtimeClient } from "./realtime/RealtimeClient";
import { RealtimeProvider } from "./realtime/RealtimeProvider";
import { useAutomaticShift, usePosShift } from "./hooks/usePosData";
import { OpeningShiftScreen } from "./pages/OpeningShiftScreen";
import type { POSOrder } from "./lib/posContracts";
import { REALTIME_BRIDGE_URL } from "./lib/env";
import { createRealtimeSocket } from "./lib/peakSocket";
import { getApiBaseUrl } from "./lib/peakConfig";
import { signInKeyOf } from "./lib/operationalSession";
import {
  createRealtimeCursorStorage,
  noPosCatchUp,
} from "./lib/realtimeBackfill";
import { personLabel } from "./lib/staffLabel";
import { terminalRoute } from "./lib/terminalRoute";
import { applyModeDefaultTheme } from "./lib/theme";
import { clockTime, shiftChipWords } from "./lib/words";
import { defaultWorkspacePage, isDisplayMode, workspaceNav, type WorkspacePage } from "./lib/workspace";
import { TillShell } from "./shell/TillShell";
import { ChangePinSheet, PIN_CHANGED_WORDS } from "./shell/ChangePinSheet";
import { Banner, Toast, ToastRegion, TouchKeyboardProvider } from "./components/system";
import { OFFLINE_BANNER } from "./register/offlineWords";
import { placeOf } from "./lib/tillPlace";
import { useApprovers } from "./approvals/supervisors";
import { SyncChip, SyncProblemBanner, SyncSheet, useSyncCenter } from "./sync/SyncCenter";

type Page = WorkspacePage;

function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(id);
  }, []);
  return clockTime(now);
}

/** Update, key-storage and offline notices. Inside the shell they sit under the top bar. */
function ShellBanners({ offlineCash = false, sync = null }: { offlineCash?: boolean; sync?: ReactNode }) {
  return (
    <>
      <TestBusinessBanner />
      {sync}
      {offlineCash ? (
        <Banner tone="warning" data-testid="offline-banner">
          {OFFLINE_BANNER}
        </Banner>
      ) : null}
      <PrinterProblemBanner />
      <UpdaterBanner />
      <KeyStorageBanner />
    </>
  );
}

/** Named setting: how long a short confirmation stays on the till. */
export const NOTICE_SECONDS = 6;

/** A short confirmation from the device session ("Your new PIN is set. …"), shown once. */
function SessionNotice() {
  const { notice, clearNotice } = useDeviceSession();
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(clearNotice, NOTICE_SECONDS * 1000);
    return () => window.clearTimeout(timer);
  }, [notice, clearNotice]);
  return notice ? (
    <ToastRegion>
      <Toast tone="success">
        <span data-testid="session-notice">{notice}</span>
      </Toast>
    </ToastRegion>
  ) : null;
}

function PosShell() {
  const { session, switchStaff, identity, roster, readyForOfflineWith, showNotice } = useDeviceSession();
  const [changingPin, setChangingPin] = useState(false);
  const offlineCash = session?.mode === "offline-cash";
  const nav = workspaceNav(offlineCash ? "offline-cash" : identity?.mode);
  const [page, setPage] = useState<Page>(() =>
    defaultWorkspacePage(offlineCash ? "offline-cash" : identity?.mode),
  );
  const clock = useClock();
  const { shift } = usePosShift();
  const person = personLabel(session?.staffId, roster);
  const sync = useSyncCenter();
  // The order on Sell's ticket, kept while the person looks at Orders or the
  // kitchen and back (F-236); Orders' "Add items" puts an open order here.
  // It goes with the person: locking the till starts the next one empty.
  const [sellOrder, setSellOrder] = useState<POSOrder | null>(null);
  // A switch from the open-orders bar starts Sell again on that order: what
  // was selected or open on the last one never follows to the next.
  const [sellStart, setSellStart] = useState(0);

  if (!nav.some((item) => item.page === page)) {
    setPage(nav[0]?.page ?? "orders");
  }

  return (
    <TillShell
      mode={identity?.mode}
      offlineCash={offlineCash}
      page={page}
      onNavigate={setPage}
      place={placeOf(identity)}
      person={person}
      shift={shiftChipWords(shift)}
      clock={clock}
      connection={<SyncChip sync={sync} />}
      banners={<ShellBanners offlineCash={offlineCash} sync={<SyncProblemBanner sync={sync} />} />}
      onSwitchPerson={() => switchStaff()}
      onLock={() => switchStaff()}
      // A PIN is Yetu's to change: never while the till works offline.
      onChangePin={offlineCash ? undefined : () => setChangingPin(true)}
      workspaceVariant={page === "new" || page === "orders" || page === "kitchen" ? "full" : "padded"}
    >
      {page === "orders" ? (
        <ActiveOrders
          onNewOrder={() => setPage("new")}
          onAddItems={(order) => {
            setSellOrder(order);
            setPage("new");
          }}
        />
      ) : page === "new" ? (
        offlineCash ? (
          <OfflineNewOrder />
        ) : (
          <NewOrder
            key={sellStart}
            resume={sellOrder}
            onTicket={setSellOrder}
            onSwitch={(order) => {
              setSellOrder(order);
              setSellStart((n) => n + 1);
            }}
          />
        )
      ) : page === "kitchen" ? (
        <Kitchen />
      ) : page === "manager" ? (
        <Manager />
      ) : (
        <Diagnostics />
      )}
      <SyncSheet sync={sync} />
      <ChangePinSheet
        open={changingPin}
        onOpenChange={setChangingPin}
        onChanged={(pin) => {
          showNotice(PIN_CHANGED_WORDS);
          void readyForOfflineWith(pin);
        }}
      />
      <SessionNotice />
    </TillShell>
  );
}

/**
 * One realtime connection for each signed-in session: made when a person
 * signs in, closed when the till locks. It sits above the shift check, so
 * opening the shift (or the check answering) never reconnects.
 */
function RealtimeSession({ children, live }: { children: ReactNode; live: boolean }) {
  const queryClient = useQueryClient();
  const client = useMemo(
    () =>
      new RealtimeClient({
        createSocket: () => createRealtimeSocket({ peakApiUrl: getApiBaseUrl(), bridgeUrl: REALTIME_BRIDGE_URL }),
        backfillEvents: noPosCatchUp,
        cursorStorage: createRealtimeCursorStorage(),
      }),
    [],
  );

  return (
    <RealtimeProvider client={client} queryClient={queryClient} live={live}>
      {children}
    </RealtimeProvider>
  );
}

/**
 * Only reached once `phase === "ready"` — i.e. a real staff session already
 * exists (PIN unlock sets it before ever advancing the phase this far). Only
 * here is it safe to call `usePosShift()`: it resolves the property/outlet
 * from that session, and calling it any earlier — before pairing, before
 * unlock — has nothing real to resolve. Split into its own component (rather
 * than an early return inside AuthGate) so the hook is never called
 * conditionally within one component, honoring the Rules of Hooks.
 */
function ReadyGate() {
  const { session, identity, prepareOffline } = useDeviceSession();
  const offlineCash = session?.mode === "offline-cash";
  const { shift, isLoading: shiftLoading } = usePosShift();
  // A kitchen or bar display takes no cash, so it needs no shift and never asks for one.
  const display = isDisplayMode(identity?.mode);
  // The outlet may open its shifts by itself: then there is no float screen to show.
  const automatic = useAutomaticShift({ display });
  // Asked at sign-in, so an approval sheet opens offering only the right people (F-249).
  useApprovers();
  // Yetu gives a till its offline start-up only while a shift is open (409
  // before), so one signed in before opening the shift asks again once it
  // opens (F-228); one that signed in to an open shift had it at sign-in.
  const opensShiftHere = useRef(false);
  if (!offlineCash && !shiftLoading && !shift) opensShiftHere.current = true;
  const shiftId = shift?.id;
  useEffect(() => {
    if (!shiftId || !opensShiftHere.current) return;
    opensShiftHere.current = false;
    void prepareOffline?.();
  }, [shiftId, prepareOffline]);
  // Offline cash resumes a lease-bound shift locally — never open a new one
  // while Peak is unreachable (ONLINE REQUIRED for OpenShift). A kitchen or
  // bar display takes no cash, so it needs no shift (owner, 2026-10-12; Yetu's
  // station-ticket routes check no shift either).
  const route = terminalRoute(
    "ready",
    offlineCash || !shiftLoading,
    offlineCash || Boolean(shift) || automatic.state === "reopening",
    { shiftRequired: !display },
  );
  return (
    <>
      <span className="sr-only" data-testid="shell-state">
        {route}
      </span>
      {route === "NO_SHIFT" ? (
        <AccessFrame banners={<ShellBanners />}>
          {automatic.state === "off" ? (
            <OpenShiftScreen notice={automatic.words} onTryAgain={automatic.tryAgain} />
          ) : (
            <OpeningShiftScreen words={automatic.state === "opening" ? automatic.words : undefined} checking={automatic.state === "checking"} />
          )}
        </AccessFrame>
      ) : (
        <PosShell />
      )}
    </>
  );
}

/**
 * Maps device phase to the single on-screen route. Terminal vocabulary is
 * enforced in `terminalRoute` / `shellStateOf` and their tests.
 */
function AuthGate() {
  const { phase, identity, session, serverSessionPending } = useDeviceSession();
  const mode = identity?.mode;

  // A device nobody has chosen a theme for follows its paired mode's default
  // (Light for tills, Dark for kitchen and bar displays). A choice made on the
  // device always wins; nothing is stored here.
  useEffect(() => {
    applyModeDefaultTheme(mode);
  }, [mode]);

  let screen: ReactNode;
  let route: string;
  switch (phase) {
    case "bootstrapping":
      route = "STARTING";
      screen = <Splash />;
      break;
    case "needs-url":
      route = "UNCONFIGURED";
      screen = <SetupScreen />;
      break;
    case "unpaired":
      route = "UNPROVISIONED";
      screen = <PairingScreen />;
      break;
    case "waiting":
      route = "PAIRING";
      screen = <PairingScreen />;
      break;
    case "locked":
      route = "LOCKED";
      screen = <PinUnlock />;
      break;
    case "ready":
      // ReadyGate renders its own shell-state marker once it knows the
      // shift outcome — nothing to render here.
      // Banners render inside the shell (under its top bar) from here on.
      return (
        // One connection for each sign-in: the same from the till opening on the PIN to Yetu's session arriving.
        <RealtimeSession key={signInKeyOf(session) ?? session?.token ?? "signed-in"} live={!serverSessionPending}>
          <IdleLockOverlay />
          <ReadyGate />
        </RealtimeSession>
      );
  }

  return (
    <AccessFrame
      banners={
        <>
          <TestBusinessBanner />
          <UpdaterBanner />
          <KeyStorageBanner />
        </>
      }
    >
      <span className="sr-only" data-testid="shell-state">
        {route}
      </span>
      {screen}
    </AccessFrame>
  );
}

export function App() {
  return (
    <DeviceSessionProvider>
      <UpdaterProvider>
        <TouchKeyboardProvider>
          <AuthGate />
        </TouchKeyboardProvider>
      </UpdaterProvider>
    </DeviceSessionProvider>
  );
}
