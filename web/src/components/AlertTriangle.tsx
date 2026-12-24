/** A warning triangle told by its shape, not its color (0.5.1). Drawn, because phones may swap the ⚠ character for an emoji. */
export function AlertTriangle({ size = 14 }: { size?: number }) {
  return (
    <svg className="alert-tri" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.6 15 14.2H1Z" fill="currentColor" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M8 5.8v4M8 12v.2" stroke="var(--frame)" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
