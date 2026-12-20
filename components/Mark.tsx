// The Cove mark: a C with the lens bead sitting in its mouth. Drawn on the
// same 64 grid as app/icon.svg, so the header and the browser tab agree.
export const Mark = ({ size = 22 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden focusable="false">
    <path
      d="M43.9 18.07A17 17 0 1 0 43.9 45.93"
      fill="none"
      stroke="var(--amber)"
      strokeWidth="8.2"
      strokeLinecap="round"
    />
    <circle cx="45.95" cy="32" r="5" fill="var(--amber)" />
    <circle cx="45.95" cy="32" r="1.9" fill="var(--base)" />
  </svg>
);
