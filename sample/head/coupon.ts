export function applyCoupon(amount: number, code: string) {
  if (code === 'SAVE10' && amount >= 50) {
    return amount * 0.9;
  }
  return amount;
}
