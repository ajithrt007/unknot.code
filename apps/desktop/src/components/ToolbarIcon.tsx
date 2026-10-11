export function ToolbarIcon({ name }: { name: "expand" | "collapse" | "reload" }) {
  const paths = {
    expand: "m7 8 5-5 5 5 M7 16l5 5 5-5",
    collapse: "m7 4 5 5 5-5 M7 20l5-5 5 5",
    reload: "M20 4v6h-6 M20 10a8 8 0 1 0-1 8",
  };
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={paths[name]} />
  </svg>;
}
