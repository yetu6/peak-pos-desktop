import { prepareBillBranding } from "../print/billBranding";
import { rememberPreviewToken, previewTokenFor } from "../print/preparedPreview";
import { cacheOutletOrderSettings } from "../lib/outletOrderSettings";
import { cacheTestBusiness } from "../lib/testBusiness";
import { rememberSampleFacts } from "../print/samplePapers";
import { cacheOutletMoney, cachedOutletMoney, moneySettingsFrom } from "../lib/outletMoneySettings";
import type { FnbTillMenu } from "../fnb/fnbContracts";
import type { PrintResult } from "../lib/kitchenTicketPrint";
import { tagNote } from "../fnb/fnbWords";
import { printFor, printJobNow } from "../print/printFor";
import { PRINTERS_PLACE } from "../print/printProblems";
import { loadPrinterSettings } from "../print/printerStore";
import { useEffect, useMemo, useRef, useState } from "react";
import { automaticOpenProblem, AUTOMATIC_OPEN_MAX_WAITS, AUTOMATIC_OPEN_RETRY_MS, SHIFT_NOT_OPENED_WORDS } from "../cash/autoShiftWords";
import { beginClosingHere, endClosingHere, forgetClosedShift, rememberClosedShift, useClosedHere } from "../cash/closedShift";
import { setShiftReopening } from "../cash/shiftReopening";
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { POSCatalog } from "../lib/posContracts";
import { createPosApi } from "../lib/posApi";
import { describePosError } from "../lib/posErrors";
import { READ_AFTER_RECORD_FAILED } from "../lib/problemWords";
import { devIdentityFromEnv } from "../lib/env";
import { useRealtimeEvents } from "../realtime/RealtimeProvider";
import { isOrderEvent } from "../realtime/subscriptions";
import { getOperationalSession } from "../lib/operationalSession";
import { listWholeList } from "../orders/orderPages";
import { OPEN_MOST_PAGES } from "../orders/ordersSettings";
import type {
  CashMoneyType,
  DiscountKind,
  PaymentMethod,
  POSOrder,
  POSRefundQuoteRequest,
  POSRefundRequest,
  POSShift,
  ServiceType,
} from "../lib/posContracts";

export function usePropertyId(): string {
  const session = getOperationalSession();
  if (session?.propertyId) return session.propertyId;
  return devIdentityFromEnv().propertyId;
}

export function useOutletId(): string {
  const session = getOperationalSession();
  if (session?.outletId) return session.outletId;
  return devIdentityFromEnv().outletId;
}

/**
 * R6A-C: this property's authoritative effective capabilities and this
 * staff member's own current-property POS permission grants, both received
 * once at PIN login (`createRestrictedPOSSession`) and held only in the
 * in-memory operational session — never derived from property_type, an
 * outlet, a role NAME, or local configuration. UX composition only: every
 * mutation these gate is still re-checked against this same authority by
 * the backend on every call, and a stale/forged value here changes nothing
 * about what the server will actually accept.
 */
export function usePropertyCapabilities(): string[] {
  return getOperationalSession()?.capabilities ?? [];
}

export function usePosPermissions(): string[] {
  return getOperationalSession()?.permissions ?? [];
}

/**
 * Whether this till sees only the orders its holder took. Yetu says so itself
 * in the catalog (ownOrdersOnly: no pos.order.read_all, and the outlet's
 * "Waiters see only the orders they take" switch still on). Until the catalog
 * has loaded, or against an older Yetu, the permission decides: a role without
 * pos.order.read_all is a waiter.
 */
export function ownOrdersOnlyFor(permissions: readonly string[], catalogSays: boolean | undefined): boolean {
  return typeof catalogSays === "boolean" ? catalogSays : !permissions.includes("pos.order.read_all");
}

export function useOwnOrdersOnly(): boolean {
  const permissions = usePosPermissions();
  const propertyId = usePropertyId();
  const outletId = useOutletId();
  // Reads the catalog the till already loaded; never fetches it.
  const catalog = useQuery<POSCatalog>({ queryKey: ["pos", "catalog", propertyId, outletId], enabled: false });
  // The menu is kept across a switch of person (Plan C). Its "only my orders"
  // is Yetu's answer for whoever it was read for: never for someone else.
  const readForThem = catalog.data && catalogTag(catalog.data)?.readFor === permissionsKey(permissions);
  return ownOrdersOnlyFor(permissions, readForThem ? catalog.data?.ownOrdersOnly : undefined);
}

export function useHasCapability(code: string): boolean {
  return usePropertyCapabilities().includes(code);
}

export function useHasPermission(resourceAction: string): boolean {
  return usePosPermissions().includes(resourceAction);
}

/** Every mutation-with-side-effects generates exactly one Idempotency-Key
 *  when the user initiates the action. A later automatic or manual retry of
 *  THAT SAME intended mutation must reuse it; a new user action mints a new
 *  one. Callers get a fresh key by calling `next()` once per new intent. */
export function useIdempotencyKey(): { current: string; next: () => string } {
  const [key, setKey] = useState(() => crypto.randomUUID());
  return {
    current: key,
    next: () => {
      const fresh = crypto.randomUUID();
      setKey(fresh);
      return fresh;
    },
  };
}

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown }>): Promise<T> {
  const { data, error } = await promise;
  if (error) throw new Error(JSON.stringify(error) === "{}" ? String(error) : JSON.stringify(error));
  if (data === undefined) return undefined as T;
  return data;
}

/** Surfaces the coherent operational message for any thrown mutation error. */
export function useMutationMessage(error: unknown): string | null {
  if (!error) return null;
  try {
    return describePosError(JSON.parse((error as Error).message)).message;
  } catch {
    return describePosError(error).message;
  }
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** What the till keeps from the outlet's menu each time Yetu sends it. */
function rememberCatalog(propertyId: string | null, outletId: string | null, catalog: POSCatalog): void {
  cacheOutletMoney(propertyId, outletId, catalog);
  cacheOutletOrderSettings(propertyId, outletId, catalog);
  cacheTestBusiness(propertyId, outletId, catalog?.testBusiness);
  // What Print sample papers shows the business: its money and its VAT rate, kept for offline.
  const taxed = catalog?.products?.find((product) => product.taxRateBp > 0) ?? catalog?.products?.[0];
  rememberSampleFacts(propertyId, outletId, { currency: taxed?.currency, vatRateBp: taxed?.taxRateBp });
}

/**
 * What the till knows about the copy of the menu it holds: Yetu's ETag for it
 * (asked with If-None-Match; Yetu's tag differs for each role, because "only
 * my orders" does), and the permissions of the person it was read for. Kept
 * beside the very object in the cache, so the two never disagree.
 */
interface CatalogTag {
  etag: string | null;
  readFor: string;
}

const catalogTags = new WeakMap<object, CatalogTag>();

function catalogTag(catalog: POSCatalog): CatalogTag | undefined {
  return catalogTags.get(catalog);
}

/** One person's permissions as one string, the same whatever order Yetu or the kit lists them in. */
function permissionsKey(permissions: readonly string[] | undefined): string {
  return [...(permissions ?? [])].sort().join(" ");
}

export function catalogQueryKey(propertyId: string, outletId: string) {
  return ["pos", "catalog", propertyId, outletId] as const;
}

function isCatalogKey(key: readonly unknown[]): boolean {
  return key[0] === "pos" && key[1] === "catalog";
}

/**
 * The menu sign-in has just read, kept as the one the till sells from
 * (2026-11-05: at Casanova it was read twice in a sign-in, each read a trip
 * to Yetu). The selling screen then reads it again only once it is stale.
 * `etag`: Yetu's tag for it; `permissions`: of the person it was read for.
 */
export function keepSignInCatalog(
  queryClient: QueryClient,
  propertyId: string,
  outletId: string,
  catalog: POSCatalog,
  tag: { etag?: string | null; permissions?: readonly string[] } = {},
): void {
  rememberCatalog(propertyId, outletId, catalog);
  catalogTags.set(catalog, { etag: tag.etag ?? null, readFor: permissionsKey(tag.permissions) });
  queryClient.setQueryData(catalogQueryKey(propertyId, outletId), catalog);
}

/** Whether the till already holds this outlet's menu (from an earlier sign-in). */
export function hasKeptCatalog(queryClient: QueryClient, propertyId: string, outletId: string): boolean {
  return queryClient.getQueryData(catalogQueryKey(propertyId, outletId)) !== undefined;
}

/**
 * A person leaves the till: everything read for them goes (orders,
 * approvers, the shift, every mutation), but the menu stays for the next
 * person (Plan C). A menu still being read for the one who left is stopped,
 * so their answer never lands in the kept copy; the next person asks again.
 */
export function forgetPersonData(queryClient: QueryClient): void {
  void queryClient.cancelQueries({ predicate: (query) => isCatalogKey(query.queryKey) });
  queryClient.removeQueries({ predicate: (query) => !isCatalogKey(query.queryKey) });
  queryClient.getMutationCache().clear();
}

/** A new person at the till: the kept menu is asked for again, with its tag (a 304 keeps it). */
export function revalidateCatalog(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ predicate: (query) => isCatalogKey(query.queryKey) });
}

export function useCatalog() {
  const propertyId = usePropertyId();
  const outletId = useOutletId();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: catalogQueryKey(propertyId, outletId),
    queryFn: async () => {
      // The session this read goes out under; its token (and Yetu's own permissions) arrive with it.
      const session = getOperationalSession();
      const kept = queryClient.getQueryData<POSCatalog>(catalogQueryKey(propertyId, outletId));
      const tag = kept ? catalogTag(kept) : undefined;
      const result = await createPosApi().getCatalog(tag?.etag);
      // (A test's stand-in for the API may answer without the response itself.)
      const response = result.response as Response | undefined;
      if (response?.status === 304) {
        if (!kept || !tag) throw new Error("Yetu said the menu has not changed, but the till no longer holds it.");
        // Yetu's copy for this person is the one the till has.
        catalogTags.set(kept, { etag: tag.etag, readFor: permissionsKey(session?.permissions) });
        return kept;
      }
      const catalog = await unwrap(Promise.resolve(result));
      rememberCatalog(propertyId ?? null, outletId ?? null, catalog);
      catalogTags.set(catalog, { etag: response?.headers?.get("ETag") ?? null, readFor: permissionsKey(session?.permissions) });
      return catalog;
    },
    retry: false,
    staleTime: 60_000,
  });
}

export function useSetProductAvailability() {
  const queryClient = useQueryClient();
  const propertyId = usePropertyId();
  const outletId = useOutletId();
  return useMutation({
    mutationFn: (input: { productId: string; isAvailable: boolean }) =>
      unwrap(createPosApi().setProductAvailability(input.productId, input.isAvailable)),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["pos", "catalog", propertyId, outletId] }),
  });
}

/**
 * The outlet's one authoritative currency — mirrors how the local-first
 * path reads `LocalCatalogView.currency` from the signed offline snapshot.
 * `POSCatalog` itself carries no top-level currency field (Peak catalogs are
 * single-currency per outlet), so any fetched product's currency is the
 * outlet's currency. Undefined only until the catalog has loaded or if it
 * is genuinely empty; callers must not assume a default in that window.
 */
export function useCatalogCurrency(): string | undefined {
  const catalog = useCatalog();
  return catalog.data?.products[0]?.currency;
}

// ---------------------------------------------------------------------------
// Shift (till)
// ---------------------------------------------------------------------------

function shiftStorageKey(propertyId: string, outletId: string): string {
  return `peak-pos-shift-${propertyId}-${outletId}`;
}

/**
 * The shift-id pointer itself lives in TanStack Query's cache (not a local
 * useState) so every call site — the header's TillControls and a page's own
 * `usePosShift()` are two independent hook invocations — reads and writes
 * the SAME value. A local useState here previously desynced them: opening a
 * shift updated the header but left the selling workspace showing "No open
 * shift" until a full remount. Found live during R6A-C visual certification.
 */
function shiftIdQueryKey(propertyId: string, outletId: string) {
  return ["pos", "shift-id", propertyId, outletId] as const;
}

export function usePosShift() {
  const propertyId = usePropertyId();
  const outletId = useOutletId();
  const queryClient = useQueryClient();
  const idKey = shiftIdQueryKey(propertyId, outletId);
  const offlineCash = getOperationalSession()?.mode === "offline-cash";

  // Authoritative resume: server open shift wins over a stale localStorage id.
  const { data: shift, isLoading: shiftLoading } = useQuery({
    queryKey: ["pos", "shift", "current", propertyId, outletId],
    queryFn: async () => {
      const api = createPosApi();
      const current = await api.getCurrentShift();
      if (current.data && (current.data.status === "OPEN" || current.data.status === "PENDING_VARIANCE_APPROVAL")) {
        localStorage.setItem(shiftStorageKey(propertyId, outletId), current.data.id);
        queryClient.setQueryData(idKey, current.data.id);
        return current.data;
      }
      const storedId =
        queryClient.getQueryData<string | null>(idKey) ??
        localStorage.getItem(shiftStorageKey(propertyId, outletId));
      if (!storedId) {
        queryClient.setQueryData(idKey, null);
        return null;
      }
      const { data, error } = await api.getShift(storedId);
      if (error || !data || (data.status !== "OPEN" && data.status !== "PENDING_VARIANCE_APPROVAL")) {
        localStorage.removeItem(shiftStorageKey(propertyId, outletId));
        queryClient.setQueryData(idKey, null);
        return null;
      }
      queryClient.setQueryData(idKey, data.id);
      return data;
    },
    enabled: !offlineCash,
    staleTime: 30_000,
    retry: false,
  });

  const open = useMutation({
    mutationFn: async (args: { openingCashMinor: number; idempotencyKey: string }) =>
      unwrap(createPosApi().openShift(args.openingCashMinor, args.idempotencyKey)),
    onSuccess: (data: POSShift) => {
      localStorage.setItem(shiftStorageKey(propertyId, outletId), data.id);
      queryClient.setQueryData(idKey, data.id);
      queryClient.setQueryData(["pos", "shift", "current", propertyId, outletId], data);
      queryClient.invalidateQueries();
    },
  });

  // The outlet opens its shifts by itself: no float, one idempotency key per attempt.
  const openAutomatically = useMutation({
    mutationFn: async (args: { idempotencyKey: string }) => unwrap(createPosApi().openShiftAutomatically(args.idempotencyKey)),
    onSuccess: (data: POSShift) => {
      localStorage.setItem(shiftStorageKey(propertyId, outletId), data.id);
      queryClient.setQueryData(idKey, data.id);
      queryClient.setQueryData(["pos", "shift", "current", propertyId, outletId], data);
      queryClient.invalidateQueries();
    },
  });

  const close = useMutation({
    // Before Yetu is asked: from here a closed shift is the person's own, never one for the till to replace.
    onMutate: () => beginClosingHere(),
    onError: () => endClosingHere(),
    mutationFn: async (args: {
      countedCashMinor: number;
      supervisorStaffId?: string;
      supervisorPin?: string;
      /** S17b: hand the shift's open tabs over to the next shift. */
      handOver?: boolean;
      idempotencyKey: string;
    }) => {
      const currentId =
        shift?.id ??
        queryClient.getQueryData<string | null>(idKey) ??
        localStorage.getItem(shiftStorageKey(propertyId, outletId));
      if (!currentId) throw new Error("No open shift");
      return unwrap(
        createPosApi().closeShift(
          currentId,
          {
            countedCashMinor: args.countedCashMinor,
            supervisorStaffId: args.supervisorStaffId,
            supervisorPin: args.supervisorPin,
            ...(args.handOver ? { handOver: true } : {}),
          },
          args.idempotencyKey,
        ),
      );
    },
    onSuccess: (data: POSShift) => {
      if (data.status === "CLOSED") {
        // Marked before the shift is cleared below; the sheet remembers it again with the currency it shows.
        const currency = queryClient.getQueryData<POSCatalog>(["pos", "catalog", propertyId, outletId])?.products[0]?.currency;
        rememberClosedShift({ shift: data, currency, at: new Date() }, getOperationalSession()?.staffId ?? null);
        localStorage.removeItem(shiftStorageKey(propertyId, outletId));
        queryClient.setQueryData(idKey, null);
        queryClient.setQueryData(["pos", "shift", "current", propertyId, outletId], null);
      } else {
        endClosingHere();
      }
      queryClient.invalidateQueries();
    },
  });

  return { shift: shift ?? null, open, openAutomatically, close, isLoading: shiftLoading };
}

/** What the shift screen shows while the till opens the shift by itself. */
export type AutomaticShift =
  /**
   * Not this till's business: the setting is off, the role takes no orders, a
   * display, or the person opens it. `words` is why the till shows Open shift
   * anyway; `tryAgain` asks Yetu once more (absent when only a cashier can open it).
   */
  | { state: "off"; words?: string; tryAgain?: () => void }
  | { state: "checking" }
  | { state: "opening"; words?: string }
  /** Yetu closed this till's shift by itself and the next is being opened: the order screen stays. */
  | { state: "reopening" };

const isOpenShift = (read: POSShift | null | undefined): read is POSShift =>
  read != null && (read.status === "OPEN" || read.status === "PENDING_VARIANCE_APPROVAL");

/**
 * The outlet's "opens its shifts by itself" setting (the catalog's
 * opensShiftAutomatically): with no shift open, the till asks Yetu to open one
 * instead of showing Open shift, and again when Yetu closes the shift under a
 * running till (pos.shift.closed with automatic, or a read that finds it gone).
 * One ask per absence of a shift; while Yetu is still catching the business
 * date up, or can't be reached, it asks again every AUTOMATIC_OPEN_RETRY_MS,
 * at most AUTOMATIC_OPEN_MAX_WAITS times in a row, then stops with the words
 * and Try again: it never loops. A role that takes no orders (pos.order.send)
 * never asks: Yetu would refuse it. The person who closed the shift here (or
 * is looking at its result) opens the next themselves. While the next shift
 * opens under a running till the state is "reopening", so the order screen is
 * never taken away from a waiter mid-order. A kitchen or bar display
 * (`display`) never asks: it takes no cash, and Yetu would move every waiting
 * bill of the outlet onto its shift.
 */
export function useAutomaticShift({ display }: { display: boolean }): AutomaticShift {
  const outletId = useOutletId();
  const propertyId = usePropertyId();
  const queryClient = useQueryClient();
  const { shift, isLoading, openAutomatically } = usePosShift();
  const catalog = useCatalog();
  const canTakeOrders = useHasPermission("pos.order.send");
  const keys = useIdempotencyKey();
  // Only the person who closed it here is looking at its result; anyone else signing in gets the next shift.
  const closedHere = useClosedHere(getOperationalSession()?.staffId);
  const offlineCash = getOperationalSession()?.mode === "offline-cash";
  const [stopped, setStopped] = useState<{ words: string; tryAgain: boolean } | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  // The id of the shift Yetu closed, while the next one is being opened.
  const [reopeningAfter, setReopeningAfter] = useState<string | null>(null);
  const asked = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Waits in a row since a shift was last open (or Try again): at most AUTOMATIC_OPEN_MAX_WAITS.
  const waits = useRef(0);
  // The shift this till last held. Found gone (a read after a missed closed event), the next one is being opened.
  const held = useRef<string | null>(null);
  if (shift) held.current = shift.id;
  const keyOf = useRef(keys.next);
  keyOf.current = keys.next;
  const mutateRef = useRef(openAutomatically.mutateAsync);
  mutateRef.current = openAutomatically.mutateAsync;

  const catalogKnown = catalog.data !== undefined || catalog.isError;
  const switchedOn = catalog.data?.opensShiftAutomatically === true;
  const mayAsk = switchedOn && canTakeOrders && !offlineCash && !display;
  const eligible = mayAsk && !isLoading && !shift && !closedHere;
  // Decided in this render, not in an effect: one render without it would take the order screen away.
  const lostShift = eligible && held.current !== null;
  // What the timers and events below must see now, not as of the render that made them.
  const now = useRef({ eligible, mayAsk, shiftId: shift?.id ?? null, closedHere });
  now.current = { eligible, mayAsk, shiftId: shift?.id ?? null, closedHere };

  const shiftKey = ["pos", "shift", "current", propertyId, outletId];
  const reread = () => queryClient.invalidateQueries({ queryKey: ["pos", "shift", "current"] });
  const stopRetry = () => {
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
  };

  /** Yetu won't open it now: the till's screen, with the words, and Try again unless only a cashier can open it. */
  const stop = (words: string, tryAgain: boolean): void => {
    stopRetry();
    held.current = null;
    setWaiting(null);
    setReopeningAfter(null);
    setStopped({ words, tryAgain });
  };

  /** Wait, then ask again, saying why (`words`); past the cap, stop with them. */
  const askLater = (words: string | null): void => {
    stopRetry();
    if (waits.current >= AUTOMATIC_OPEN_MAX_WAITS) return stop(words ?? SHIFT_NOT_OPENED_WORDS, true);
    waits.current += 1;
    setWaiting(words);
    retry.current = setTimeout(() => {
      retry.current = null;
      // Something happened meanwhile (a shift opened, a close was made here): then nothing is left to ask.
      if (now.current.eligible) ask();
    }, AUTOMATIC_OPEN_RETRY_MS);
  };

  const ask = (): void => {
    mutateRef.current({ idempotencyKey: keyOf.current() }).then(
      () => {
        setWaiting(null);
        setStopped(null);
      },
      (error: unknown) => {
        const problem = automaticOpenProblem(error);
        if (problem?.kind === "already-open") {
          setWaiting(null);
          // Read this till's shift again; a read that brings none (it failed, or the shift closed since) is tried again later.
          void reread().then(() => {
            if (!isOpenShift(queryClient.getQueryData<POSShift | null>(shiftKey))) askLater(null);
          });
          return;
        }
        if (problem?.kind === "catching-up" || problem?.kind === "unreachable") return askLater(problem.words);
        stop(problem?.words ?? SHIFT_NOT_OPENED_WORDS, problem?.kind !== "counted");
      },
    );
  };

  const tryAgain = (): void => {
    stopRetry();
    waits.current = 0;
    setStopped(null);
    asked.current = true;
    ask();
  };

  useEffect(() => {
    if (!eligible || asked.current) return;
    asked.current = true;
    ask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible]);

  useEffect(() => {
    if (!shift) return;
    // A shift is open: the next absence starts afresh. The last closed shift's result is old news.
    asked.current = false;
    waits.current = 0;
    stopRetry();
    setStopped(null);
    setWaiting(null);
    forgetClosedShift();
    setReopeningAfter((closedId) => (closedId !== null && closedId !== shift.id ? null : closedId));
  }, [shift]);

  // A close made here, or the setting going away, ends any wait for a second ask.
  useEffect(() => {
    if (closedHere || !mayAsk) {
      stopRetry();
      setReopeningAfter(null);
    }
  }, [closedHere, mayAsk]);

  useEffect(() => stopRetry, []);

  const reopening = mayAsk && stopped === null && (reopeningAfter !== null || lostShift);
  useEffect(() => {
    setShiftReopening(reopening);
    return () => setShiftReopening(false);
  }, [reopening]);

  useRealtimeEvents({ kind: "outletOrders", outletId }, (event) => {
    if (event.type !== "pos.shift.closed" && event.type !== "pos.shift.opened") return;
    const current = now.current;
    // Which shift closed: the event's own (its aggregate), else the one this till holds.
    const closedId = event.type === "pos.shift.closed" ? (event.aggregateId ?? (typeof event.payload?.shiftId === "string" ? event.payload.shiftId : null)) : null;
    // Yetu itself closed the shift this till is working on: keep the order screen while the next one opens.
    // The close of a shift that is no longer this till's (the next is already read) changes nothing here.
    const keepScreen =
      event.type === "pos.shift.closed" && event.payload?.automatic === true && current.shiftId !== null && current.mayAsk && !current.closedHere &&
      (closedId === null || closedId === current.shiftId);
    const waitingFor = keepScreen ? (closedId ?? current.shiftId) : null;
    if (waitingFor) setReopeningAfter(waitingFor);
    // Read the shift again at once rather than at the next poll; once it settles with another shift open, the wait is over.
    void reread().then(() => {
      if (!waitingFor) return;
      const read = queryClient.getQueryData<POSShift | null>(shiftKey);
      if (isOpenShift(read) && read.id !== waitingFor) setReopeningAfter(null);
    });
  });

  if (offlineCash || !canTakeOrders || display) return { state: "off" };
  if (reopening) return { state: "reopening" };
  if (shift || isLoading || closedHere) return { state: "off" };
  // The setting is not known yet: the screen waits rather than flash Open shift.
  if (!catalogKnown) return { state: "checking" };
  if (!switchedOn) return { state: "off" };
  if (stopped) return stopped.tryAgain ? { state: "off", words: stopped.words, tryAgain } : { state: "off", words: stopped.words };
  return waiting ? { state: "opening", words: waiting } : { state: "opening" };
}

export function useCashMovements(shiftId: string | undefined) {
  return useQuery({
    queryKey: ["pos", "cash-movements", shiftId],
    queryFn: async () => (await unwrap(createPosApi().listCashMovements(shiftId!))).items,
    enabled: Boolean(shiftId),
  });
}

export function useRecordCashMovement(shiftId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      movementType: CashMoneyType;
      amountMinor: number;
      reason: string;
      supervisorStaffId?: string;
      supervisorPin?: string;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().recordCashMovement(
          {
            movementType: args.movementType,
            amountMinor: args.amountMinor,
            reason: args.reason,
            ...(args.movementType === "CASH_OUT"
              ? { supervisorStaffId: args.supervisorStaffId, supervisorPin: args.supervisorPin }
              : {}),
          },
          args.idempotencyKey,
        ),
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pos", "cash-movements", shiftId] });
      queryClient.invalidateQueries({ queryKey: ["pos", "shift"] });
    },
  });
}

/** The drawer opened without a sale (fbc-peak #289): Yetu records it, then the till opens the drawer. */
/**
 * Each waiter's money on the open shift (fbc-peak #327): everyone's for the
 * cashier, only their own for a waiter. Read again often: a waiter's payment
 * or a handover elsewhere changes it.
 */
export function useWaitersMoney(enabled: boolean) {
  return useQuery({
    queryKey: ["pos", "waiters-money"],
    queryFn: async () => unwrap(createPosApi().getWaitersMoney()),
    enabled,
    refetchInterval: 15_000,
    retry: false,
  });
}

/** Cash a waiter hands in, as the cashier counted it: it goes into the drawer. */
export function useReceiveFromWaiter() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { staffId: string; countedMinor: number; idempotencyKey: string }) =>
      unwrap(createPosApi().receiveFromWaiter(args.staffId, args.countedMinor, args.idempotencyKey)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["pos", "waiters-money"] });
      void queryClient.invalidateQueries({ queryKey: ["pos", "cash-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["pos", "shift"] });
    },
  });
}

export function useRecordDrawerOpened(shiftId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { reason: string; idempotencyKey: string }) =>
      unwrap(createPosApi().recordDrawerOpened(args.reason, args.idempotencyKey)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pos", "cash-movements", shiftId] });
    },
  });
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/** Authoritative outlet-bound open orders (GET /pos/orders?view=open, every
 *  page, oldest first: S5b). REST is the source of truth on load and
 *  reconnect; realtime events only tell this hook to ask again. */
export function useActiveOrders() {
  const outletId = useOutletId();
  const query = useQuery({
    queryKey: ["pos", "orders", "active", outletId],
    queryFn: async () => {
      const api = createPosApi();
      // Every page, or an error: never part of the open orders as if all (2026-10-27).
      const orders = await listWholeList(
        (cursor) => unwrap(api.listOrderPage({ view: "open", ...(cursor ? { cursor } : {}) })),
        OPEN_MOST_PAGES,
      );
      // The business's VAT mode, as its orders carry it: Print sample papers shows it the same way.
      const session = getOperationalSession();
      const known = orders.find((order) => typeof order.pricesIncludeTax === "boolean");
      if (known) rememberSampleFacts(session?.propertyId, session?.outletId, { pricesIncludeTax: known.pricesIncludeTax });
      return orders;
    },
    retry: false,
  });
  const queryClient = useQueryClient();
  useRealtimeEvents({ kind: "outletOrders", outletId }, async (event) => {
    // A shift closing may leave its tabs open, handed over (S17b): ask Yetu again.
    if (event.type === "pos.shift.closed" || event.type === "pos.shift.opened") {
      queryClient.invalidateQueries({ queryKey: ["pos", "orders", "active", outletId] });
      return;
    }
    // A station ticket's step moves its order too (Yetu syncs the order's
    // status from its tickets), but Yetu sends only the ticket's news.
    if (!isOrderEvent(event.type) && !event.type.startsWith("pos.station_ticket.")) return;
    queryClient.invalidateQueries({ queryKey: ["pos", "orders", "active", outletId] });
  });
  return query;
}

export function useStationTickets(enabled = true) {
  const outletId = useOutletId();
  const query = useQuery({
    queryKey: ["pos", "station-tickets", outletId],
    queryFn: async () => {
      const res = await unwrap(createPosApi().listStationTickets(true));
      return res.items ?? [];
    },
    enabled,
    retry: false,
  });
  const queryClient = useQueryClient();
  useRealtimeEvents({ kind: "outletOrders", outletId }, async (event) => {
    if (
      event.type.startsWith("pos.order.") ||
      event.type.startsWith("pos.station_ticket.") ||
      event.type === "pos.print_job.created"
    ) {
      queryClient.invalidateQueries({ queryKey: ["pos", "station-tickets", outletId] });
    }
  });
  return query;
}

/** Asks Yetu for one order as it is now: after a refusal that says it changed on another till. */
export function useFetchOrder() {
  const queryClient = useQueryClient();
  return (orderId: string) =>
    queryClient.fetchQuery({ queryKey: ["pos", "order", orderId], queryFn: () => unwrap(createPosApi().getOrder(orderId)), staleTime: 0 });
}

export function useOrder(orderId: string | undefined) {
  return useQuery({
    queryKey: ["pos", "order", orderId],
    queryFn: async () => {
      const order = await unwrap(createPosApi().getOrder(orderId!));
      // Whether this business's prices hold their VAT: Print sample papers shows it the same way.
      const session = getOperationalSession();
      rememberSampleFacts(session?.propertyId, session?.outletId, { pricesIncludeTax: order?.pricesIncludeTax === true });
      return order;
    },
    enabled: Boolean(orderId),
  });
}

function invalidateOrders(queryClient: ReturnType<typeof useQueryClient>, answered?: POSOrder) {
  queryClient.invalidateQueries({ queryKey: ["pos", "orders"] });
  // The order Yetu just answered with is as Yetu has it (F-255): only the others are asked again.
  queryClient.invalidateQueries({ queryKey: ["pos", "order"], predicate: (query) => answered === undefined || query.queryKey[2] !== answered.id });
  queryClient.invalidateQueries({ queryKey: ["pos", "station-tickets"] });
}

/** Keep Yetu's answer to a change of an order, and ask again for what it may have moved. */
function keepAnswer(queryClient: ReturnType<typeof useQueryClient>, order: POSOrder) {
  queryClient.setQueryData(["pos", "order", order.id], order);
  invalidateOrders(queryClient, order);
}

export function useCreateOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      shiftId: string;
      serviceType?: ServiceType;
      tableLabel?: string;
      guestCount?: number;
      notes?: string;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().createOrder(
          {
            shiftId: args.shiftId,
            serviceType: args.serviceType,
            tableLabel: args.tableLabel,
            guestCount: args.guestCount,
            notes: args.notes,
          },
          args.idempotencyKey,
        ),
      ),
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
      const session = getOperationalSession();
      if (typeof order.pricesIncludeTax === "boolean") rememberSampleFacts(session?.propertyId, session?.outletId, { pricesIncludeTax: order.pricesIncludeTax });
    },
  });
}

/**
 * Yetu's answer to an add: the order with the line on it, or (`stale`) the
 * order as Yetu has it now, read again because the add was made on an older
 * version and nothing was added. The caller decides whether to ask again.
 */
export interface AddItemAnswer {
  order: POSOrder;
  stale: boolean;
}

export function useAddOrderItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: {
      orderId: string;
      productId: string;
      /** A size of the item (the Restaurant & Bar module's); left out, its default size. Yetu prices it. */
      variantId?: string;
      quantity: number;
      modifierOptionIds?: string[];
      version: number;
      idempotencyKey: string;
    }): Promise<AddItemAnswer> => {
      try {
        const order = await unwrap(
          createPosApi().addItem(
            args.orderId,
            {
              productId: args.productId,
              ...(args.variantId ? { variantId: args.variantId } : {}),
              quantity: args.quantity,
              modifierOptionIds: args.modifierOptionIds,
              version: args.version,
            },
            args.idempotencyKey,
          ),
        );
        return { order, stale: false };
      } catch (err) {
        // STALE_VERSION: nothing was added. Read the order as it is now, and say so.
        const message = err instanceof Error ? err.message : String(err);
        if (/STALE_VERSION|stale version/i.test(message)) {
          return { order: await unwrap(createPosApi().getOrder(args.orderId)), stale: true };
        }
        throw err;
      }
    },
    onSuccess: ({ order }: AddItemAnswer) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useRemoveOrderItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { orderId: string; itemId: string; version: number; idempotencyKey: string }) =>
      unwrap(createPosApi().removeItem(args.orderId, args.itemId, args.version, args.idempotencyKey)),
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

/** How many of an unsent line (the stepper); Yetu prices the line as it was added. */
export function useSetLineQuantity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { orderId: string; itemId: string; quantity: number; version: number; idempotencyKey: string }) =>
      unwrap(createPosApi().setItemQuantity(args.orderId, args.itemId, args.quantity, args.version, args.idempotencyKey)),
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useSendOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: {
      orderId: string; version: number; idempotencyKey: string; stations?: readonly string[];
      /** Once Yetu has the round: its tickets exist then, so they print before the order is read back (2026-11-05). */
      afterSent?: () => void;
    }) => {
      const token = previewTokenFor(args.orderId, "ROUND");
      await unwrap(createPosApi().sendOrder(args.orderId, args.version, args.idempotencyKey, args.stations, ...(token ? [token] : [])));
      args.afterSent?.();
      return unwrap(createPosApi().getOrder(args.orderId));
    },
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useTransitionOrderStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: {
      orderId: string;
      status: "PREPARING" | "READY" | "SERVED";
      version: number;
      idempotencyKey: string;
    }) => {
      try {
        await unwrap(
          createPosApi().transitionStatus(args.orderId, args.status, args.version, args.idempotencyKey),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/STALE_VERSION|stale version/i.test(message)) {
          const fresh = await unwrap(createPosApi().getOrder(args.orderId));
          await unwrap(
            createPosApi().transitionStatus(
              args.orderId,
              args.status,
              fresh.version,
              args.idempotencyKey,
            ),
          );
          return unwrap(createPosApi().getOrder(args.orderId));
        }
        throw err;
      }
      return unwrap(createPosApi().getOrder(args.orderId));
    },
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useTransitionStationTicket() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      ticketId: string;
      status: "PREPARING" | "READY" | "SERVED";
      version: number;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().transitionStationTicket(
          args.ticketId,
          args.status,
          args.version,
          args.idempotencyKey,
        ),
      ),
    onSuccess: () => {
      invalidateOrders(queryClient);
    },
  });
}

/**
 * The order read back after Yetu recorded a payment or a room charge. If only
 * this read fails, the error says so (READ_AFTER_RECORD_FAILED), so the Pay
 * sheet treats it as a lost answer and asks again with the same key, never
 * as Yetu refusing the payment.
 */
async function readAfterRecorded(orderId: string): Promise<POSOrder> {
  try {
    return await unwrap(createPosApi().getOrder(orderId));
  } catch {
    throw new Error(JSON.stringify({ code: READ_AFTER_RECORD_FAILED }));
  }
}

export function useRecordTender() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: {
      orderId: string;
      paymentMethod: PaymentMethod;
      paymentChannelId?: string;
      amountMinor: number;
      reference?: string;
      version: number;
      idempotencyKey: string;
    }) => {
      await unwrap(
        createPosApi().recordTender(
          args.orderId,
          { paymentMethod: args.paymentMethod, ...(args.paymentChannelId ? { paymentChannelId: args.paymentChannelId } : {}), amountMinor: args.amountMinor, reference: args.reference, version: args.version },
          args.idempotencyKey,
        ),
      );
      return readAfterRecorded(args.orderId);
    },
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useApplyDiscount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      orderId: string;
      kind: DiscountKind;
      value: number;
      reason: string;
      supervisorStaffId: string;
      supervisorPin: string;
      version: number;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().applyDiscount(
          args.orderId,
          {
            kind: args.kind,
            value: args.value,
            reason: args.reason,
            supervisorStaffId: args.supervisorStaffId,
            supervisorPin: args.supervisorPin,
            version: args.version,
          },
          args.idempotencyKey,
        ),
      ),
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

export function useChargeToRoom() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: { orderId: string; stayId: string; idempotencyKey: string }) => {
      await unwrap(createPosApi().chargeToRoom(args.orderId, args.stayId, args.idempotencyKey));
      return readAfterRecorded(args.orderId);
    },
    onSuccess: (order: POSOrder) => {
      keepAnswer(queryClient, order);
    },
  });
}

/** Voids some or all of a sent line with a supervisor (fbc-peak 00125); Yetu answers the order. */
export function useVoidItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      orderId: string;
      itemId: string;
      quantity: number;
      reason: string;
      /** Both or neither: with neither the cancel is alone (fbc-peak 00161). */
      supervisorStaffId?: string;
      supervisorPin?: string;
      version: number;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().voidItem(
          args.orderId,
          args.itemId,
          {
            quantity: args.quantity,
            reason: args.reason,
            ...(args.supervisorStaffId && args.supervisorPin ? { supervisorStaffId: args.supervisorStaffId, supervisorPin: args.supervisorPin } : {}),
            version: args.version,
          },
          args.idempotencyKey,
        ),
      ),
    onSuccess: () => invalidateOrders(queryClient),
  });
}

/** Voids the whole order with a different supervisor's PIN; one sent item comes off with useVoidItem. */
export function useVoidOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      orderId: string;
      reason: string;
      /** Both or neither: with neither the cancel is alone (fbc-peak 00161). */
      supervisorStaffId?: string;
      supervisorPin?: string;
      version: number;
      idempotencyKey: string;
    }) =>
      unwrap(
        createPosApi().voidOrder(
          args.orderId,
          {
            reason: args.reason,
            ...(args.supervisorStaffId && args.supervisorPin ? { supervisorStaffId: args.supervisorStaffId, supervisorPin: args.supervisorPin } : {}),
            version: args.version,
          },
          args.idempotencyKey,
        ),
      ),
    onSuccess: () => invalidateOrders(queryClient),
  });
}

// ---------------------------------------------------------------------------
// Refunds by item (S7). The till never works money out: the quote is Yetu's,
// and so is every amount on the refund.
// ---------------------------------------------------------------------------

/** What was given back on an order, and what each line and payment can still give. */
export function useOrderRefunds(orderId: string | undefined) {
  return useQuery({
    queryKey: ["pos", "order-refunds", orderId],
    queryFn: () => unwrap(createPosApi().listPOSOrderRefunds(orderId!)),
    enabled: Boolean(orderId),
    retry: false,
  });
}

/**
 * Yetu's figures for the refund being built (quotePOSRefund writes nothing).
 * Asked again whenever the items or the split change; the last answer stays
 * on screen while the next one comes.
 */
export function useRefundQuote(orderId: string, body: POSRefundQuoteRequest | null) {
  return useQuery({
    queryKey: ["pos", "refund-quote", orderId, body],
    queryFn: () => unwrap(createPosApi().quotePOSRefund(orderId, body!)),
    enabled: body !== null && body.lines.length > 0,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** recordPOSRefund under the caller's key: the same key for a retry of the same refund. */
export function useRecordRefund() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { orderId: string; body: POSRefundRequest; idempotencyKey: string }) =>
      unwrap(createPosApi().recordPOSRefund(args.orderId, args.body, args.idempotencyKey)),
    onSuccess: (refund) => {
      invalidateOrders(queryClient);
      queryClient.invalidateQueries({ queryKey: ["pos", "order-refunds", refund.orderId] });
      // Cash given back lowers the drawer's expected cash.
      queryClient.invalidateQueries({ queryKey: ["pos", "shift"] });
    },
  });
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

export function useReceipt(orderId: string | undefined) {
  return useQuery({
    queryKey: ["pos", "receipt", orderId],
    queryFn: () => unwrap(createPosApi().getReceipt(orderId!)),
    enabled: Boolean(orderId),
    retry: false,
  });
}

/**
 * The bill for an open order, before the guest pays (fbc-peak #288): Yetu
 * makes it and records it in the order's history; this till prints it on
 * its bill printer. `failed` is what the printer said when it didn't.
 */
export function usePrintBill() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: { orderId: string; idempotencyKey: string }) => {
      const token = previewTokenFor(args.orderId, "BILL");
      const job = await unwrap(createPosApi().printBill(args.orderId, args.idempotencyKey, ...(token ? [token] : [])));
      const result = await printJobNow(job);
      return { job, failed: result.ok ? undefined : result.error };
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["pos", "order", variables.orderId] });
      void queryClient.invalidateQueries({ queryKey: ["pos", "orders"] });
    },
  });
}

export function useReprintReceipt() {
  const queryClient = useQueryClient();
  const propertyId = usePropertyId();
  return useMutation({
    mutationFn: async (args: { orderId: string; idempotencyKey: string }) => {
      const receipt = await unwrap(createPosApi().reprintReceipt(args.orderId, args.idempotencyKey));
      // The reprint is a chained pos_print_jobs row; the terminal claims and
      // physically prints it exactly like the original and kitchen tickets.
      // Its source is the order (receipt.id is the copy's own id: asking for
      // that printed nothing). `failed` is what the printer said when it
      // didn't print the copy (F-233): Yetu made it either way.
      const results = await printFor(propertyId, args.orderId);
      return { receipt, failed: results.find((result) => !result.ok)?.error };
    },
    onSuccess: (_data, variables) =>
      queryClient.invalidateQueries({ queryKey: ["pos", "receipt", variables.orderId] }),
  });
}

// ---------------------------------------------------------------------------
// Room charge — R6A-C: offered only when the authoritative session context
// says both the property has LODGING active and this staff member holds
// pos.room_charge.create at this property (see docs/
// POS_DESKTOP_R6A_CLOSURE.md and POS_DESKTOP_R6A_CERTIFICATION.md — this
// replaces the earlier empty-candidate-search heuristic now that fbc-peak
// exposes the real signal at PIN login).
// ---------------------------------------------------------------------------

export function useRoomChargeCandidates(query: string) {
  const needle = query.trim();
  return useQuery({
    queryKey: ["pos", "room-charge-candidates", needle],
    queryFn: () => unwrap(createPosApi().listRoomChargeCandidates(needle)),
    enabled: needle.length > 0,
  });
}

/** Whether to offer "Charge to room" at all — a synchronous read of the
 *  session's own authoritative context, not a network probe. Backend
 *  capability/permission checks on the actual posting endpoint remain the
 *  real authority regardless of what this returns. */
export function useRoomChargeAvailability(): { data: boolean } {
  const hasLodging = useHasCapability("LODGING");
  const canRoomCharge = useHasPermission("pos.room_charge.create");
  return { data: hasLodging && canRoomCharge };
}

// ---------------------------------------------------------------------------
// POS Day Close — a distinct, deliberately out-of-the-way action; the
// backend alone knows whether this staff member and this property qualify
// (see error mapping: FORBIDDEN / CAPABILITY_NOT_ENABLED both surface here).
// ---------------------------------------------------------------------------

export function useCloseBusinessDay() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (idempotencyKey: string) => unwrap(createPosApi().closeBusinessDay(idempotencyKey)),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

// ---------------------------------------------------------------------------
// Print jobs (kitchen tickets, receipts) already sent for a source id.
// ---------------------------------------------------------------------------

/** Staff's tags for an item, from the menu Yetu last sent this till, grouped or not (F-231). */
function menuTags(queryClient: ReturnType<typeof useQueryClient>, outletId: string | undefined) {
  const menu = queryClient.getQueryData<FnbTillMenu>(["fnb", "menu", outletId]);
  return (productId: string) => (menu ? tagNote(menu, productId) : undefined);
}

/** What Print order (ROUND) or Print bill (BILL) would print now, for the preview; asked afresh each time. */
export function usePaperPreview(orderId: string, kind: "ROUND" | "AGAIN" | "BILL") {
  return useQuery({
    queryKey: ["pos", "papers", orderId, kind],
    queryFn: async () => {
      const preview = await unwrap(createPosApi().previewPapers(orderId, kind));
      rememberPreviewToken(orderId, kind, preview.previewToken);
      return preview.papers;
    },
    retry: false,
    gcTime: 0,
  });
}

/**
 * This till's printers. Read again whenever a screen that shows them opens,
 * so a printer changed in Status a moment ago is the one the preview shows.
 */
export function usePrinterSettings() {
  return useQuery({ queryKey: ["printers", "settings"], queryFn: async () => prepareBillBranding(await loadPrinterSettings()), retry: false, refetchOnMount: "always" });
}

/** This till prints no kitchen tickets (Status, Printers): a copy would print nowhere. */
export class KitchenPaperOff extends Error {
  constructor() {
    super(`This till doesn't print kitchen tickets. A manager can turn them on in ${PRINTERS_PLACE}.`);
    this.name = "KitchenPaperOff";
  }
}

/**
 * S8a: prints the latest round's kitchen ticket again (or a round named),
 * marked COPY, on this till's kitchen printer. Yetu makes the copy; this till
 * prints it. `failed` is what the printer said when it didn't.
 */
export function useReprintKitchenTickets() {
  const queryClient = useQueryClient();
  const propertyId = usePropertyId();
  const outletId = useOutletId();
  return useMutation({
    mutationFn: async (args: { orderId: string; idempotencyKey: string; roundNumber?: number }) => {
      const settings = await loadPrinterSettings();
      if (!settings.kitchenTickets) throw new KitchenPaperOff();
      const token = previewTokenFor(args.orderId, "AGAIN");
      const reprint = await unwrap(createPosApi().reprintKitchenTickets(args.orderId, args.idempotencyKey, args.roundNumber, ...(token ? [token] : [])));
      const results = await printFor(propertyId, args.orderId, menuTags(queryClient, outletId), settings);
      return { reprint, failed: results.find((result) => !result.ok)?.error };
    },
  });
}

/** S17b: the open tabs of a shift, from the outlet's open orders: how many, and what they owe. */
export interface OpenTabs {
  count: number;
  owedMinor: number;
  /** Each tab going over, as the close lists it. */
  tabs?: readonly POSOrder[];
}

export function useOpenTabsOf(shiftId: string | undefined): OpenTabs {
  const { data: orders = [] } = useActiveOrders();
  return useMemo(() => {
    const mine = orders.filter((order) => order.shiftId === shiftId && order.status !== "CLOSED" && order.status !== "VOIDED");
    return { count: mine.length, owedMinor: mine.reduce((sum, order) => sum + order.remainingMinor, 0), tabs: mine };
  }, [orders, shiftId]);
}

/** S17b: takes a tab handed over to the next shift onto this till's open shift. */
export function useTakeOverTab() {
  const queryClient = useQueryClient();
  const outletId = useOutletId();
  return useMutation({
    mutationFn: (args: { orderId: string; idempotencyKey: string }) =>
      unwrap(createPosApi().takeOverTab(args.orderId, args.idempotencyKey)),
    onSuccess: (order) => {
      queryClient.setQueryData(["pos", "order", order.id], order);
      queryClient.invalidateQueries({ queryKey: ["pos", "orders", "active", outletId] });
    },
  });
}

export function usePrintAfter(propertyId: string) {
  const printing = useRef(false);
  const queryClient = useQueryClient();
  const outletId = useOutletId();
  // What each job did, so the screen can say when one didn't print (F-233).
  return async (sourceId: string | undefined): Promise<PrintResult[]> => {
    if (!sourceId || printing.current) return [];
    printing.current = true;
    try {
      // Kitchen tickets to the kitchen's printer, with staff's tags from the menu Yetu last sent (S8a).
      return await printFor(propertyId, sourceId, menuTags(queryClient, outletId));
    } finally {
      printing.current = false;
    }
  };
}

export function useOrdersByStatus(statuses: POSOrder["status"][]) {
  const { data: orders = [] } = useActiveOrders();
  return useMemo(() => orders.filter((order) => statuses.includes(order.status)), [orders, statuses]);
}

/** Advisory opening cash and quick notes; never part of offline financial authority. */
export function useOutletMoneySettings() {
 const propertyId = usePropertyId();
 const outletId = useOutletId();
 const catalog = useCatalog();
 return catalog.data ? moneySettingsFrom(catalog.data) : cachedOutletMoney(propertyId ?? null, outletId ?? null);
}
