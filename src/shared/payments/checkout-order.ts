/**
 * Mint the gateway order a customer pays against, and the block the app's Checkout needs.
 *
 * Placement, group placement and both retry paths used to each call Razorpay directly and
 * hand-build the same block. One function now, so the gateway that creates the order is always
 * the one `getGateway()` resolves — in production Razorpay, in tests the scriptable stand-in.
 */
import { getGateway } from '@/shared/payments/gateway.js';

/** Hand-off for the app's Razorpay Checkout (present only on gateway-pending placements). */
export type GatewayCheckoutBlock = {
  gateway: 'razorpay';
  keyId: string;
  gatewayOrderId: string;
  amountPaise: number;
  currency: 'INR';
};

/** The block for an already-minted gateway order (a replay reopens the same Checkout). */
export function gatewayCheckoutBlock(gatewayOrderId: string, amountPaise: number): GatewayCheckoutBlock {
  return {
    gateway: 'razorpay',
    keyId: getGateway().publishableKey(),
    gatewayOrderId,
    amountPaise,
    currency: 'INR',
  };
}

export async function mintGatewayCheckout(input: {
  amountPaise: number;
  receipt: string;
  notes: Record<string, string>;
}): Promise<GatewayCheckoutBlock> {
  const order = await getGateway().createOrder(input);
  return gatewayCheckoutBlock(order.id, input.amountPaise);
}
