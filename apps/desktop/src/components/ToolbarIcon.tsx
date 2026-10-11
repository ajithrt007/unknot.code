export function ToolbarIcon({ name }: { name: "expand" | "collapse" | "reload" | "settings" }) {
  const paths = {
    expand: "m7 8 5-5 5 5 M7 16l5 5 5-5",
    collapse: "m7 4 5 5 5-5 M7 20l5-5 5 5",
    settings: "M10.44 4.66 L10.69 2.09 L13.31 2.09 L13.56 4.66 A7.5 7.5 0 0 1 16.08 5.71 L18.09 4.07 L19.93 5.91 L18.29 7.92 A7.5 7.5 0 0 1 19.34 10.44 L21.91 10.69 L21.91 13.31 L19.34 13.56 A7.5 7.5 0 0 1 18.29 16.08 L19.93 18.09 L18.09 19.93 L16.08 18.29 A7.5 7.5 0 0 1 13.56 19.34 L13.31 21.91 L10.69 21.91 L10.44 19.34 A7.5 7.5 0 0 1 7.92 18.29 L5.91 19.93 L4.07 18.09 L5.71 16.08 A7.5 7.5 0 0 1 4.66 13.56 L2.09 13.31 L2.09 10.69 L4.66 10.44 A7.5 7.5 0 0 1 5.71 7.92 L4.07 5.91 L5.91 4.07 L7.92 5.71 A7.5 7.5 0 0 1 10.44 4.66 Z",
    reload: "M20 4v6h-6 M20 10a8 8 0 1 0-1 8",
  };
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={paths[name]} />
    {name === "settings" && <circle cx="12" cy="12" r="3" />}
  </svg>;
}
