// Inline SVG glyphs for the item types (the 18 icon names a custom type may pick) and the timeline's own marks. Always
// decorative: the type name is text beside it.
const PATHS: Record<string, string> = {
  travel: "M3 13l18-8-6 16-3-7z",
  stay: "M3 19v-9m0 6h18m0 3v-5a3 3 0 0 0-3-3H9v5M6 11h.01",
  food: "M7 3v18M4 3v5a3 3 0 0 0 6 0V3M17 21V3c-3 2-4 6-3 10h3",
  activity: "M4 7h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4zM14 7v10",
  rest: "M20 14A8 8 0 1 1 10 4a6 6 0 0 0 10 10z",
  explore: "M12 21s7-6 7-11a7 7 0 0 0-14 0c0 5 7 11 7 11zM12 10h.01",
  star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z",
  heart: "M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z",
  camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  music: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  bag: "M5 8h14l1 12H4zM9 8V6a3 3 0 0 1 6 0v2",
  sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5",
  mountain: "M3 19l6-11 4 7 3-4 5 8z",
  car: "M4 16v-4l2-5h12l2 5v4zM4 16v2h3v-2M17 16v2h3v-2M7 12h.01M17 12h.01",
  boat: "M3 16l2 4h14l2-4zM12 3v10M12 4l6 8h-6",
  bike: "M6 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 15l4-7h5l3 7M10 8L8 6",
  gift: "M4 11h16v9H4zM3 8h18v3H3zM12 8v12M12 8c-3 0-4-4-1.5-4C12 4 12 8 12 8zM12 8c3 0 4-4 1.5-4C12 4 12 8 12 8z",
  flag: "M5 21V4M5 4h12l-2 4 2 4H5",
  overlap: "M8 6h11v11M5 9h11v11H5z",
  pin: "M12 21s7-6 7-11a7 7 0 0 0-14 0c0 5 7 11 7 11zM12 10h.01",
  gap: "M20 14A8 8 0 1 1 10 4a6 6 0 0 0 10 10zM4 20L20 4",
  plus: "M12 5v14M5 12h14",
  check: "M5 12.5l4.5 4.5L19 7.5",
  share: "M16 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.6 13.5l4.8 2.9M13.4 6.6l-4.8 2.9",
};

// The 18 icons a custom type may pick, in the server's allow-list order (not Object.keys(PATHS): that includes the
// timeline's own marks).
export const TYPE_ICONS: readonly string[] = [
  "travel",
  "stay",
  "food",
  "activity",
  "rest",
  "explore",
  "star",
  "heart",
  "camera",
  "music",
  "bag",
  "sun",
  "mountain",
  "car",
  "boat",
  "bike",
  "gift",
  "flag",
];

// An unknown name draws the star.
function iconPath(name: string): string {
  return Object.hasOwn(PATHS, name) ? (PATHS[name] ?? "") : (PATHS.star ?? "");
}

export function TypeIcon({ name }: { name: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-icon={Object.hasOwn(PATHS, name) ? name : "star"}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={iconPath(name)} />
    </svg>
  );
}
