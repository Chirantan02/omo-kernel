export function add(a: number, b: number): number {
  return a + b;
}

/**
 * Calculate tax on a given amount.
 * @param price - The base amount to calculate tax on.
 * @param taxRate - Optional tax rate (e.g., 0.1 for 10%). Defaults to 0.1.
 */
export function calculateTax(price: number, taxRate: number = 0.1): number {
  return price * taxRate;
}
