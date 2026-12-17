import { calculateTotal } from './pricing';

export function submitOrder(amount: number) {
  return { total: calculateTotal(amount) };
}
