import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

/** Measure overflow rather than truncating a name at an arbitrary character count. */
export function MarqueeLabel({ text }: { text: string }) {
  const container = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const measure = () => setWidth(label.current && container.current && label.current.scrollWidth > container.current.clientWidth
      ? label.current.scrollWidth : 0);
    const observer = new ResizeObserver(measure);
    if (container.current) observer.observe(container.current);
    if (label.current) observer.observe(label.current);
    measure();
    return () => observer.disconnect();
  }, [text]);
  return <span ref={container} className={`marquee${width ? " marquee--overflow" : ""}`} title={text}>
    <span className="marquee__track" style={{ "--marquee-distance": `-${width + 32}px`,
      "--marquee-duration": `${Math.max(7, (width + 32) / 45)}s` } as CSSProperties}>
      <span ref={label}>{text}</span>
      {width > 0 && <span aria-hidden="true" className="marquee__copy">{text}</span>}
    </span>
  </span>;
}
