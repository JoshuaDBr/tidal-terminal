/**
 * Scroll bars that vanish (0.5.1). CSS can style them but not tell when they are in use: a list is marked
 * data-sb="on" while it scrolls or the mouse is over its bar, and "off" a moment later. Styles: app.css, "scroll bars".
 */
export const LINGER_MS = 900;

export function vanishingScrollbars(doc: Document = document): void {
  const timers = new WeakMap<HTMLElement, number>();
  const show = (el: HTMLElement) => {
    window.clearTimeout(timers.get(el));
    if (el.dataset.sb !== "on") el.dataset.sb = "on";
    timers.set(el, window.setTimeout(() => { el.dataset.sb = "off"; }, LINGER_MS));
  };
  doc.addEventListener("scroll", (e) => { if (e.target instanceof HTMLElement) show(e.target); }, { capture: true, passive: true });
  doc.addEventListener("pointermove", (e) => {
    const el = e.target;
    if (e.pointerType !== "mouse" || !(el instanceof HTMLElement)) return;
    // The bar belongs to the list but lies outside its content box.
    const onY = el.scrollHeight > el.clientHeight && e.offsetX >= el.clientWidth && el.offsetWidth - el.clientWidth > 4;
    const onX = el.scrollWidth > el.clientWidth && e.offsetY >= el.clientHeight && el.offsetHeight - el.clientHeight > 4;
    if (onY || onX) show(el);
  }, { capture: true, passive: true });
}
