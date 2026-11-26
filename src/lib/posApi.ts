import { createApiClient, type ApiResult } from "./api";
import type { POSPaper, POSPrintJob,
  CashMoneyType,
  DiscountKind,
  PaymentMethod,
  POSBusinessDayCloseResult,
  POSCashMovement,
  POSCatalog,
  POSOrder,
  POSOrderPage,
  POSOrderRefunds,
  POSKitchenReprint,
  POSReceipt,
  POSRefund,
  POSRefundQuote,
  POSRefundQuoteRequest,
  POSRefundRequest,
  POSRoomChargeCandidate,
  POSApprover,
  POSShift,
  POSStationTicket,
  POSTenderResult,
  POSWaiterMoney,
  POSWaitersMoney,
  ServiceType,
} from "./posContracts";

/**
 * Every operationId here is named after fbc-peak's OpenAPI operationId
 * (`api/openapi/peak.openapi.yaml`, tag POS, schema 86) so the two can be
 * diffed by eye. No endpoint is invented; nothing here predates R5/R5C.
 *
 * Idempotency keys are always supplied by the CALLER, not generated inside
 * this module. A caller that retries the same intended mutation (a network
 * timeout, a lost response) must pass the same key back in; only a genuinely
 * new business action mints a new one (see useIdempotentAction).
 */

function idempotent(key: string): Record<string, string> {
  return { "Idempotency-Key": key };
}

export function createPosApi() {
  const client = createApiClient();
  return {
    client,

    // ---- Catalog -----------------------------------------------------
    /** `etag`: the tag of the copy the till has; Yetu answers 304 while it is still the one. */
    getCatalog(etag?: string | null): Promise<ApiResult<POSCatalog>> {
      return client.GET<POSCatalog>("/api/v1/pos/catalog", etag ? { headers: { "If-None-Match": etag } } : undefined);
    },
    setProductAvailability(
      productId: string,
      isAvailable: boolean,
    ): Promise<ApiResult<void>> {
      return client.POST<void>(
        `/api/v1/pos/catalog/products/${encodeURIComponent(productId)}/availability`,
        { body: { isAvailable } },
      );
    },

    // ---- Shifts --------------------------------------------------------
    openShift(openingCashMinor: number, idempotencyKey: string): Promise<ApiResult<POSShift>> {
      return client.POST<POSShift>("/api/v1/pos/shifts", {
        headers: idempotent(idempotencyKey),
        body: { openingCashMinor },
      });
    },
    /**
     * The outlet opens its shifts by itself: Yetu opens this till's shift with no float counted.
     * 409 POS_SHIFT_COUNTED_OPEN, POS_SHIFT_ALREADY_OPEN, POS_DAY_CATCHING_UP; 403 for a role that
     * takes no orders (the till never asks for one).
     */
    openShiftAutomatically(idempotencyKey: string): Promise<ApiResult<POSShift>> {
      return client.POST<POSShift>("/api/v1/pos/shifts/automatic", { headers: idempotent(idempotencyKey) });
    },
    /** Change my PIN (owner, 2026-11-07): the signed-in person's own, with the one they use now. */
    changeOwnPin(currentPin: string, newPin: string): Promise<ApiResult<void>> {
      return client.POST<void>("/api/v1/pos/staff/me/pin", { body: { currentPin, newPin } });
    },
    /** Who may approve what here (F-249), by the rule Yetu's approval check applies. */
    getApprovers(): Promise<ApiResult<{ approvers: POSApprover[] }>> {
      return client.GET<{ approvers: POSApprover[] }>("/api/v1/pos/approvers");
    },
    /** Resume an open (or variance-pending) shift after restart. 404 when none. */
    getCurrentShift(): Promise<ApiResult<POSShift>> {
      return client.GET<POSShift>("/api/v1/pos/shifts/current");
    },
    getShift(shiftId: string): Promise<ApiResult<POSShift>> {
      return client.GET<POSShift>(`/api/v1/pos/shifts/${encodeURIComponent(shiftId)}`);
    },
    closeShift(
      shiftId: string,
      body: { countedCashMinor: number; supervisorStaffId?: string; supervisorPin?: string; handOver?: boolean },
      idempotencyKey: string,
    ): Promise<ApiResult<POSShift>> {
      return client.POST<POSShift>(`/api/v1/pos/shifts/${encodeURIComponent(shiftId)}/close`, {
        headers: idempotent(idempotencyKey),
        body,
      });
    },
    listCashMovements(shiftId: string): Promise<ApiResult<{ items: POSCashMovement[] }>> {
      return client.GET<{ items: POSCashMovement[] }>(
        `/api/v1/pos/shifts/${encodeURIComponent(shiftId)}/cash-movements`,
      );
    },
    /** fbc-peak #327: each waiter's money on the open shift; a waiter gets only their own. */
    getWaitersMoney(): Promise<ApiResult<POSWaitersMoney>> {
      return client.GET<POSWaitersMoney>("/api/v1/pos/waiters/money");
    },
    /** fbc-peak #327: cash a waiter hands in, as counted; it goes into the drawer. */
    receiveFromWaiter(staffId: string, countedMinor: number, idempotencyKey: string): Promise<ApiResult<POSWaiterMoney>> {
      return client.POST<POSWaiterMoney>(`/api/v1/pos/waiters/${encodeURIComponent(staffId)}/handovers`, {
        headers: idempotent(idempotencyKey),
        body: { countedMinor },
      });
    },
    /** fbc-peak #289: the drawer opened without a sale, kept on the shift's cash record. */
    recordDrawerOpened(reason: string, idempotencyKey: string): Promise<ApiResult<POSCashMovement>> {
      return client.POST<POSCashMovement>("/api/v1/pos/cash-drawer/openings", {
        headers: idempotent(idempotencyKey),
        body: { reason },
      });
    },
    recordCashMovement(
      body: {
        movementType: CashMoneyType;
        amountMinor: number;
        reason: string;
        /** Required for CASH_OUT: a different supervisor's id and PIN. */
        supervisorStaffId?: string;
        supervisorPin?: string;
      },
      idempotencyKey: string,
    ): Promise<ApiResult<POSCashMovement>> {
      return client.POST<POSCashMovement>("/api/v1/pos/cash-movements", {
        headers: idempotent(idempotencyKey),
        body,
      });
    },

    // ---- Orders ----------------------------------------------------------
    /**
     * One page of the till's orders (S5b): view=open (not paid or voided,
     * oldest first) or view=paid (closed on one business day, latest paid
     * first). Keep asking with cursor=nextCursor until it is null. No limit
     * is sent: Yetu's own page size applies (YETU_POS_ORDERS_PAGE_DEFAULT).
     */
    listOrderPage(query: { view: "open" | "paid"; businessDate?: string; cursor?: string }): Promise<ApiResult<POSOrderPage>> {
      return client.GET<POSOrderPage>("/api/v1/pos/orders", { params: { query } });
    },
    getOrder(orderId: string): Promise<ApiResult<POSOrder>> {
      return client.GET<POSOrder>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}`);
    },
    createOrder(
      body: { shiftId: string; serviceType?: ServiceType; tableLabel?: string; notes?: string; guestCount?: number },
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.POST<POSOrder>("/api/v1/pos/orders", { headers: idempotent(idempotencyKey), body });
    },
    addItem(
      orderId: string,
      body: { productId: string; variantId?: string; quantity: number; modifierOptionIds?: string[]; version: number },
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.POST<POSOrder>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/items`, {
        headers: idempotent(idempotencyKey),
        body,
      });
    },
    /** Removes an UNSENT item only. A sent one is voided with a supervisor (voidItem). */
    removeItem(
      orderId: string,
      itemId: string,
      version: number,
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.DELETE<POSOrder>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}`,
        { headers: idempotent(idempotencyKey), body: { version } },
      );
    },
    /** How many of an UNSENT item (the stepper). The line keeps the price it was added at. */
    setItemQuantity(
      orderId: string,
      itemId: string,
      quantity: number,
      version: number,
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.PATCH<POSOrder>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}`,
        { headers: idempotent(idempotencyKey), body: { quantity, version } },
      );
    },
    /** The new lines go to the kitchen as the next round: all of them, or only those stations' (Print for bar). */
    sendOrder(orderId: string, version: number, idempotencyKey: string, stations?: readonly string[], previewToken?: string): Promise<ApiResult<void>> {
      return client.POST<void>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/send`, {
        headers: idempotent(idempotencyKey),
        body: { version, ...(stations?.length ? { stations } : {}), ...(previewToken ? { previewToken } : {}) },
      });
    },
    transitionStatus(
      orderId: string,
      status: "PREPARING" | "READY" | "SERVED",
      version: number,
      idempotencyKey: string,
    ): Promise<ApiResult<void>> {
      return client.POST<void>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/status/${status}`,
        { headers: idempotent(idempotencyKey), body: { version } },
      );
    },
    listStationTickets(active = true): Promise<ApiResult<{ items: POSStationTicket[] }>> {
      return client.GET<{ items: POSStationTicket[] }>("/api/v1/pos/station-tickets", {
        params: { query: { active } },
      });
    },
    transitionStationTicket(
      ticketId: string,
      status: "PREPARING" | "READY" | "SERVED",
      version: number,
      idempotencyKey: string,
    ): Promise<ApiResult<void>> {
      return client.POST<void>(
        `/api/v1/pos/station-tickets/${encodeURIComponent(ticketId)}/status/${status}`,
        { headers: idempotent(idempotencyKey), body: { version } },
      );
    },
    recordTender(
      orderId: string,
      body: { paymentMethod: PaymentMethod; paymentChannelId?: string; amountMinor: number; reference?: string; version: number },
      idempotencyKey: string,
    ): Promise<ApiResult<POSTenderResult>> {
      return client.POST<POSTenderResult>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/payments`,
        { headers: idempotent(idempotencyKey), body },
      );
    },
    applyDiscount(
      orderId: string,
      body: {
        kind: DiscountKind;
        value: number;
        reason: string;
        supervisorStaffId: string;
        supervisorPin: string;
        version: number;
      },
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.POST<POSOrder>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/discount`, {
        headers: idempotent(idempotencyKey),
        body,
      });
    },
    chargeToRoom(
      orderId: string,
      stayId: string,
      idempotencyKey: string,
    ): Promise<ApiResult<Record<string, never>>> {
      // Charged: nothing of the guest's bill comes back; the till reads the order again.
      return client.POST<Record<string, never>>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/room-charge`,
        { headers: idempotent(idempotencyKey), body: { stayId } },
      );
    },
    /**
     * voidPOSOrderItemWithSupervisor (fbc-peak 00125): some or all of a SENT line comes off with a
     * reason and a different supervisor's PIN, before the order has taken money. Yetu answers the order.
     */
    voidItem(
      orderId: string,
      itemId: string,
      body: { quantity: number; reason: string; supervisorStaffId?: string; supervisorPin?: string; version: number },
      idempotencyKey: string,
    ): Promise<ApiResult<POSOrder>> {
      return client.POST<POSOrder>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/void`,
        { headers: idempotent(idempotencyKey), body },
      );
    },
    voidOrder(
      orderId: string,
      body: { reason: string; supervisorStaffId?: string; supervisorPin?: string; version: number },
      idempotencyKey: string,
    ): Promise<ApiResult<void>> {
      return client.POST<void>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/void`, {
        headers: idempotent(idempotencyKey),
        body,
      });
    },

    // ---- Refunds (S7) ---------------------------------------------------
    /** listPOSOrderRefunds: what was given back, and each line's and payment's remaining room. */
    listPOSOrderRefunds(orderId: string): Promise<ApiResult<POSOrderRefunds>> {
      return client.GET<POSOrderRefunds>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/refunds`);
    },
    /** quotePOSRefund: the refund worked out by the server, nothing written, no approval asked. */
    quotePOSRefund(orderId: string, body: POSRefundQuoteRequest): Promise<ApiResult<POSRefundQuote>> {
      return client.POST<POSRefundQuote>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/refunds/quote`, { body });
    },
    /** recordPOSRefund: a different person's supervisor PIN; idempotent under the caller's key. */
    recordPOSRefund(orderId: string, body: POSRefundRequest, idempotencyKey: string): Promise<ApiResult<POSRefund>> {
      return client.POST<POSRefund>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/refunds`, {
        headers: idempotent(idempotencyKey),
        body,
      });
    },

    businessLogo(): Promise<ApiResult<{logo: {id:string;sha256:string} | null;url?:string;warnings:string[]}>> {
      return client.GET("/api/v1/pos/branding/logo");
    },

    // ---- Receipts -------------------------------------------------------
    getReceipt(orderId: string): Promise<ApiResult<POSReceipt>> {
      return client.GET<POSReceipt>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/receipt`);
    },
    /** Exactly what Print order (ROUND), the kitchen ticket again (AGAIN) or Print bill (BILL) would print now, printing nothing (owner, 2026-10-21). */
    previewPapers(orderId: string, kind: "ROUND" | "AGAIN" | "BILL"): Promise<ApiResult<{ papers: POSPaper[]; previewToken?: string }>> {
      return client.GET<{ papers: POSPaper[]; previewToken?: string }>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/papers/preview`, {
        params: { query: { kind } },
      });
    },
    /** fbc-peak #288: the bill for an open order, before the guest pays: a BILL print job this till prints. */
    printBill(orderId: string, idempotencyKey: string, previewToken?: string): Promise<ApiResult<POSPrintJob>> {
      return client.POST<POSPrintJob>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/bill`, {
        headers: idempotent(idempotencyKey),
        ...(previewToken ? { body: { previewToken } } : {}),
      });
    },
    reprintReceipt(orderId: string, idempotencyKey: string): Promise<ApiResult<POSReceipt>> {
      return client.POST<POSReceipt>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/receipt/reprint`,
        { headers: idempotent(idempotencyKey) },
      );
    },

    /** S17b: a tab handed over to the next shift, taken onto this till's open shift. */
    takeOverTab(orderId: string, idempotencyKey: string): Promise<ApiResult<POSOrder>> {
      return client.POST<POSOrder>(`/api/v1/pos/orders/${encodeURIComponent(orderId)}/take-over`, {
        headers: idempotent(idempotencyKey),
      });
    },

    /** S8a: the latest round's kitchen tickets again (or the round named), marked COPY. */
    reprintKitchenTickets(orderId: string, idempotencyKey: string, roundNumber?: number, previewToken?: string): Promise<ApiResult<POSKitchenReprint>> {
      return client.POST<POSKitchenReprint>(
        `/api/v1/pos/orders/${encodeURIComponent(orderId)}/kitchen-tickets/reprint`,
        { headers: idempotent(idempotencyKey), body: { ...(roundNumber === undefined ? {} : { roundNumber }), ...(previewToken ? { previewToken } : {}) } },
      );
    },

    // ---- Room charge -----------------------------------------------------
    listRoomChargeCandidates(query: string): Promise<ApiResult<POSRoomChargeCandidate[]>> {
      return client.GET<POSRoomChargeCandidate[]>("/api/v1/pos/room-charge-candidates", {
        params: { query: { q: query } },
      });
    },

    // ---- Business date (POS-only properties) ------------------------------
    closeBusinessDay(idempotencyKey: string): Promise<ApiResult<POSBusinessDayCloseResult>> {
      return client.POST<POSBusinessDayCloseResult>("/api/v1/pos/business-day/close", {
        headers: idempotent(idempotencyKey),
      });
    },
  };
}

export type PosApi = ReturnType<typeof createPosApi>;
