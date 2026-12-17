import { applyCoupon } from './coupon';

export function calculateTotal(subtotal: number, code?: string) {
  const net = code ? applyCoupon(subtotal, code) : subtotal;
  const tax = calculateTax(net);
  return net + tax;
}

function calculateTax(amount: number) {
  return amount * 0.08;
}
