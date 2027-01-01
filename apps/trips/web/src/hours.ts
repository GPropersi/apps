// The send hour's labels, copied from Dates' format.ts: "9 AM" / "12 PM" for an hour 0..23.
function hour12(h: number): number {
  return h % 12 === 0 ? 12 : h % 12;
}

export function hourLabel(h: number): string {
  return `${hour12(h)} ${h < 12 ? "AM" : "PM"}`;
}

export const HOURS: number[] = Array.from({ length: 24 }, (_, i) => i);
