export default defineNuxtPlugin(() => {
  if (!import.meta.dev) return;

  // DevTools live outside the app in shadow DOM (DevTools 4: the devframes
  // dock hosts the toolbar and panels, the inspector panel is its own
  // element). Reka UI sees their host as an outside interaction and would
  // dismiss the modal before inspection starts.
  const hosts = 'devframes-dock-embedded, devframes-dock-standalone, nuxt-devtools-inspect-panel';
  const keepOverlayOpen = (event: Event) => {
    if (event.target instanceof Element && event.target.closest(hosts)) {
      event.preventDefault();
    }
  };

  const events = ['dismissableLayer.pointerDownOutside', 'dismissableLayer.focusOutside'];
  for (const event of events) document.addEventListener(event, keepOverlayOpen, true);

  // Modal layers set pointer-events: none on the body, which the DevTools
  // hosts would inherit.
  const style = document.createElement('style');
  style.textContent = `${hosts} { pointer-events: auto; }`;
  document.head.appendChild(style);

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      for (const event of events) document.removeEventListener(event, keepOverlayOpen, true);
      style.remove();
    });
  }
});
