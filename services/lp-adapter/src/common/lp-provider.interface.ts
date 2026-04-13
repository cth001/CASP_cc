/**
 * M15 LP Adapter — LP Provider Abstraction
 *
 * Every LP integration must implement this interface. The LpRouterService
 * selects the appropriate provider at runtime based on configuration.
 *
 * Design notes:
 * - `submitOrder` is fire-and-forget (returns an LP order ID for tracking).
 * - Fills are pushed back via the `onFill` callback registered at startup.
 * - This decoupling lets real LP implementations use WebSocket / FIX / REST
 *   callbacks without the router needing to know the transport.
 */

export interface LpSubmitParams {
  orderId: string;      // CASP OMS order ID — included in LP tags / metadata
  side: 'BUY' | 'SELL';
  baseAssetSymbol: string;
  quoteAssetSymbol: string;
  baseAmount: string;
  quoteAmount: string;
}

export interface LpFillEvent {
  lpOrderId: string;
  fillBaseAmount: string;
  fillQuoteAmount: string;
  isFinalFill: boolean;
  lpFillId?: string;    // LP's idempotency key for the fill (optional)
}

export type LpFillCallback = (event: LpFillEvent) => Promise<void>;

export interface LpSubmitResult {
  /** Opaque identifier assigned by the LP for this order */
  lpOrderId: string;
}

export interface LpProvider {
  /** Unique name for this LP, used in lp_executions.lp_name */
  readonly name: string;

  /**
   * Submit an order to the LP. Must be idempotent with respect to orderId:
   * if called twice for the same orderId, should return the same lpOrderId.
   */
  submitOrder(params: LpSubmitParams): Promise<LpSubmitResult>;

  /**
   * Register a callback for fill events. Called once during module init.
   * The provider fires the callback whenever a fill arrives from the LP.
   */
  registerFillCallback(cb: LpFillCallback): void;
}

// ── Injection token ────────────────────────────────────────────────────────────
export const LP_PROVIDER = Symbol('LP_PROVIDER');
