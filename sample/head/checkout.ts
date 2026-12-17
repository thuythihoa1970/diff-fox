import { calculateTotal } from './pricing';

export function submitOrder(amount: number, coupon?: string) {
  return { total: calculateTotal(amount, coupon) };
}
