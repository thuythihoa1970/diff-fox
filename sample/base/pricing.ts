export function calculateTotal(subtotal: number) {
  const tax = calculateTax(subtotal);
  return roundMoney(subtotal + tax);
}

function calculateTax(amount: number) {
  return amount * 0.08;
}

function roundMoney(amount: number) {
  return Math.round(amount * 100) / 100;
}
