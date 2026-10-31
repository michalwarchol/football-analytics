export function toNumber(value: { toNumber(): number } | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  return value.toNumber();
}

export function toIso(value: Date | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return value.toISOString();
}
