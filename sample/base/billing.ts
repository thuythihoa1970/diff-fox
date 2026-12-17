import { calculateTotal } from './pricing';

export function renewPlan(monthlyPrice: number) {
  return calculateTotal(monthlyPrice);
}
