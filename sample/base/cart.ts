import { calculateTotal } from './pricing';

export function previewCart(items: number[]) {
  const subtotal = items.reduce((sum, cost) => sum + cost, 0);
  return calculateTotal(subtotal);
}
