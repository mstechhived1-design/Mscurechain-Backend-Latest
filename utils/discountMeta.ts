/**
 * Shared helper for normalizing and validating discount staff name & optional reason.
 */
export function resolveDiscountMeta(
  discountAmount: number,
  body: any,
  user?: any,
): { discountName?: string; discountReason?: string; error?: string } {
  const rawName =
    body?.discountName ??
    body?.discountBy ??
    body?.payment?.discountName ??
    body?.paymentSummary?.discountName ??
    body?.totals?.discountName;
  const rawReason =
    body?.discountReason ??
    body?.reason ??
    body?.payment?.discountReason ??
    body?.paymentSummary?.discountReason ??
    body?.totals?.discountReason;

  const trimmedReason =
    typeof rawReason === "string" && rawReason.trim().length > 0
      ? rawReason.trim()
      : undefined;

  if (!discountAmount || discountAmount <= 0) {
    const trimmedName =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : undefined;
    return { discountName: trimmedName, discountReason: trimmedReason };
  }

  // If the client explicitly submitted an empty string for Name, reject it.
  if (typeof rawName === "string" && rawName.trim().length === 0) {
    return { error: "Name is required when applying a discount" };
  }

  const resolvedName =
    typeof rawName === "string" && rawName.trim().length > 0
      ? rawName.trim()
      : typeof user?.name === "string" && user.name.trim().length > 0
        ? user.name.trim()
        : undefined;

  if (!resolvedName) {
    return { error: "Name is required when applying a discount" };
  }

  return { discountName: resolvedName, discountReason: trimmedReason };
}
