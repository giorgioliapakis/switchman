/** Opt-in after consent and runtime init. No text, form data, selectors, URLs or error details. */
type Signal = 'visibility' | 'click' | 'dwell' | 'scroll' | 'form' | 'vitals' | 'errors';

export function start(signals: Signal[]) {
  const api = (window as any).switchman;
  if (!api?.page) return () => {};
  const enabled = (key: Signal) => signals.includes(key);
  const controller = new AbortController();
  const options = { signal: controller.signal, passive: true, capture: true };
  const observers: { disconnect(): void }[] = [];
  const sent = new Set<string>();
  function once(name: string, value = 1) {
    if (sent.has(name)) return;
    sent.add(name);
    api.track('sm_' + name, { value });
  }

  function slotOf(target: EventTarget | null) {
    if (!(target instanceof Element)) return;
    const variant = target.closest<HTMLElement>('[data-sm-variant]');
    const slot = variant?.parentElement?.dataset.smSlot;
    const a = api.a[api.page + '.' + slot];
    if (slot && a && a.h !== 'D' && a.v === variant?.dataset.smVariant) return slot;
  }
  if (enabled('visibility') && window.IntersectionObserver) {
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        const slot = slotOf(e.target);
        if (slot && e.isIntersecting && e.intersectionRatio > 0 && getComputedStyle(e.target).visibility === 'visible') {
          once('visible_' + slot);
          io.unobserve(e.target);
        }
      }
    });
    observers.push(io);
    const observe = () => {
      // display:contents has no observable rectangle. Observe its child elements.
      for (const el of document.querySelectorAll('[data-sm-slot]>[data-sm-variant]')) {
        if (!slotOf(el)) continue;
        if (getComputedStyle(el).display === 'contents') for (const child of el.children) io.observe(child);
        else io.observe(el);
      }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe, options);
    else observe();
  }
  if (enabled('click')) document.addEventListener('click', e => {
    const slot = slotOf(e.target);
    if (slot) once('click_' + slot);
  }, options);
  if (enabled('form')) {
    for (const type of ['input', 'invalid', 'submit']) document.addEventListener(type, e => {
      if (e.target instanceof Element && e.target.closest('form')) once('form_' + type);
    }, options);
  }
  if (enabled('scroll')) window.addEventListener('scroll', () => {
    const max = document.documentElement.scrollHeight - innerHeight;
    if (max > 0) for (const level of [25, 50, 75, 100]) if (100 * (scrollY + 1) >= max * level) once('scroll_' + level);
  }, options);
  if (enabled('errors')) {
    window.addEventListener('error', () => once('error'), options);
    window.addEventListener('unhandledrejection', () => once('rejection'), options);
  }

  // Lab signals for the first foreground interval. Preserve units in event names.
  let lcp = 0, cls = 0, maxInteraction = 0;
  if (enabled('vitals') && window.PerformanceObserver) {
    for (const type of ['largest-contentful-paint', 'layout-shift', 'event']) {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
      const po = new PerformanceObserver(list => {
        for (const entry of list.getEntries() as (PerformanceEntry & { hadRecentInput?: boolean; value: number; interactionId?: number })[]) {
          if (type === 'largest-contentful-paint') lcp = entry.startTime;
          if (type === 'layout-shift' && !entry.hadRecentInput) cls += entry.value;
          if (entry.interactionId) maxInteraction = Math.max(maxInteraction, entry.duration);
        }
      });
      po.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) });
      observers.push(po);
    }
  }
  let since = document.hidden ? 0 : performance.now();
  const finish = () => {
    if (enabled('dwell') && since) once('dwell_ms', Math.round(performance.now() - since));
    if (lcp) once('lcp_ms', Math.round(lcp));
    if (maxInteraction) once('max_interaction_ms', maxInteraction);
    if (cls) once('layout_shift_sum', cls);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) finish();
    else since = performance.now();
  }, options);
  window.addEventListener('pagehide', finish, options);
  return () => {
    controller.abort();
    for (const observer of observers) observer.disconnect();
  };
}
