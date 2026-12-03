// Lives in app/ — Nuxt 4's source root is app/, so a
// root-level app.config.ts is silently ignored.
export default defineAppConfig({
  ui: {
    colors: {
      // blue matches the hand-written accents; gray is the palette every
      // hand-written gray-* class uses.
      primary: 'blue',
      neutral: 'gray',
    },
    // Nuxt UI's xs/sm badges render at 8px/10px; the dashboard's minimum text
    // size is 12px (text-xs), so the compact sizes only shrink the padding.
    badge: {
      variants: {
        size: {
          xs: { base: 'text-xs/4 px-1 py-px gap-1 rounded-sm' },
          sm: { base: 'text-xs/4 px-1.5 py-0.5 gap-1 rounded-sm' },
        },
      },
    },
    toaster: {
      slots: {
        // Keep toasts clear of the home indicator / rounded corners in the installed PWA.
        viewport: 'mb-[env(safe-area-inset-bottom)] me-[env(safe-area-inset-right)]',
      },
    },
  },
});
