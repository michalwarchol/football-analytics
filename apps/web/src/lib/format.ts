const dateOnly = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "2-digit",
});

const dateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const warsawDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatUtc(value: string, withTime = true): string {
  const date = new Date(value);
  return withTime ? dateTime.format(date) : dateOnly.format(date);
}

export function formatWarsaw(value: string): string {
  return `${warsawDateTime.format(new Date(value))} Europe/Warsaw`;
}
