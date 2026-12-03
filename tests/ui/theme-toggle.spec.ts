import { test, expect, Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

// --- Helpers ---

/** Navigate to a same-origin page for localStorage access without SPA initialization */
async function goToApiPage(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/api/health`, { waitUntil: 'networkidle' });
}

/** Clear all localStorage and navigate to dashboard for a clean start */
async function freshStart(page: Page): Promise<void> {
  await goToApiPage(page);
  await page.evaluate(() => localStorage.clear());
  await goToDashboard(page);
}

/**
 * Locate the theme toggle container — the flex div wrapping the three icon buttons.
 * Structure: aside > header > flex-row > ThemeToggle ([data-theme-toggle]) + collapse button
 */
function themeToggleGroup(page: Page): ReturnType<Page['locator']> {
  return page.locator('aside [data-theme-toggle]');
}

/** The three theme buttons in order: Default (monitor), White (sun), Dark (moon) */
function themeButton(page: Page, index: 0 | 1 | 2): ReturnType<Page['locator']> {
  return themeToggleGroup(page).locator('button').nth(index);
}

/** Shorthand accessors for the three theme buttons */
function defaultButton(page: Page) { return themeButton(page, 0); }
function lightButton(page: Page) { return themeButton(page, 1); }
function darkButton(page: Page) { return themeButton(page, 2); }

/** Check the current class list on <html> */
async function getHtmlClass(page: Page): Promise<string> {
  return (await page.locator('html').getAttribute('class')) ?? '';
}

/** Check whether the page is currently in dark mode */
async function isDarkMode(page: Page): Promise<boolean> {
  return (await getHtmlClass(page)).includes('dark');
}

/** Get the value of a CSS custom property on the document root.
 * Production builds run the CSS through a minifier that shortens
 * 6-char hex colors to 3-char form (e.g. `#ffffff` → `#fff`). The dev
 * server doesn't, so to keep the test invariant across both, we expand
 * any 3-char hex value back to 6 chars before returning. */
async function getCssVar(page: Page, varName: string): Promise<string> {
  const raw = await page.evaluate((name) => {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }, varName);
  // Expand `#abc` → `#aabbcc`
  const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(raw);
  return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}` : raw;
}

/**
 * The app's CSS aliases (--pane-tab-*, --terminal-*, --scrollbar-*) point at
 * Nuxt UI's semantic tokens, so each must resolve to the same value as its
 * token in the current mode.
 */
async function expectAlias(page: Page, alias: string, token: string): Promise<void> {
  const value = await getCssVar(page, alias);
  expect(value, alias).not.toBe('');
  expect(value, `${alias} = ${token}`).toBe(await getCssVar(page, token));
}

/** Dark mode: the surface tokens are tuned to the terminal background. */
const DARK_SURFACES: Record<string, string> = {
  '--ui-bg': '#0d1117',
  '--ui-bg-muted': '#161b22',
  '--ui-border': '#21262d',
  '--ui-border-accented': '#30363d',
};

/** Read the nuxt-color-mode preference from localStorage */
async function getStoredColorMode(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem('nuxt-color-mode'));
}

// ============================================================================

test.describe('Theme Toggle', () => {
  // -------------------------------------------------------------------------
  // 1. Default state
  // -------------------------------------------------------------------------
  test.describe('Default State', () => {
    test('dashboard loads in dark mode by default', async ({ page }) => {
      await freshStart(page);
      const htmlClass = await getHtmlClass(page);
      expect(htmlClass).toContain('dark');
    });

    test('dark mode button is highlighted on initial load', async ({ page }) => {
      await freshStart(page);
      const moon = darkButton(page);
      const classes = await moon.getAttribute('class');
      // Active button has shadow-sm (highlighted state)
      expect(classes).toContain('shadow-sm');
    });

    test('default and light buttons are not highlighted on initial load', async ({ page }) => {
      await freshStart(page);

      const monitorClasses = await defaultButton(page).getAttribute('class');
      const sunClasses = await lightButton(page).getAttribute('class');

      // Inactive buttons should NOT have the shadow-sm highlight
      expect(monitorClasses).not.toContain('shadow-sm');
      expect(sunClasses).not.toContain('shadow-sm');
    });
  });

  // -------------------------------------------------------------------------
  // 2. Button visibility and structure
  // -------------------------------------------------------------------------
  test.describe('Button Visibility', () => {
    test('three theme toggle buttons are visible in sidebar header', async ({ page }) => {
      await freshStart(page);
      const group = themeToggleGroup(page);
      await expect(group).toBeVisible();

      const buttons = group.locator('button');
      expect(await buttons.count()).toBe(3);

      for (let i = 0; i < 3; i++) {
        await expect(buttons.nth(i)).toBeVisible();
      }
    });

    test('each button contains an icon', async ({ page }) => {
      await freshStart(page);
      const buttons = themeToggleGroup(page).locator('button');

      for (let i = 0; i < 3; i++) {
        // Icons may render as SVG or CSS icon spans depending on the icon provider
        const iconCount = await buttons.nth(i).locator('svg, span[class*="i-heroicons"], span[class*="i-lucide"], span[class*="iconify"]').count();
        expect(iconCount).toBeGreaterThanOrEqual(1);
      }
    });

    test('toggle group has the rounded background container', async ({ page }) => {
      await freshStart(page);
      const group = themeToggleGroup(page);
      const classes = await group.getAttribute('class');
      expect(classes).toContain('rounded-md');
    });
  });

  // -------------------------------------------------------------------------
  // 3. Switching to light mode
  // -------------------------------------------------------------------------
  test.describe('Switch to Light Mode', () => {
    test('clicking sun button removes dark class from html', async ({ page }) => {
      await freshStart(page);
      // Confirm we start in dark
      expect(await isDarkMode(page)).toBe(true);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      expect(await isDarkMode(page)).toBe(false);
    });

    test('clicking sun button highlights it and dims the others', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      const sunClasses = await lightButton(page).getAttribute('class');
      expect(sunClasses).toContain('shadow-sm');

      const monitorClasses = await defaultButton(page).getAttribute('class');
      const moonClasses = await darkButton(page).getAttribute('class');
      expect(monitorClasses).not.toContain('shadow-sm');
      expect(moonClasses).not.toContain('shadow-sm');
    });

    test('light mode applies light CSS custom properties', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      // Light values come from Nuxt UI's light tokens, not the dark palette.
      expect(await getCssVar(page, '--terminal-bg')).not.toBe('#0d1117');
      await expectAlias(page, '--pane-tab-bg', '--ui-bg-muted');
      await expectAlias(page, '--terminal-bg', '--ui-bg');
      await expectAlias(page, '--scrollbar-track', '--ui-bg-muted');
    });

    test('sidebar background changes in light mode', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      // Dark mode paints the sidebar #0d1117 (rgb 13, 17, 23).
      const sidebar = page.locator('aside');
      const bgColor = await sidebar.evaluate((el) =>
        getComputedStyle(el).backgroundColor,
      );
      expect(bgColor).not.toBe('rgb(13, 17, 23)');
    });
  });

  // -------------------------------------------------------------------------
  // 4. Switching back to dark mode
  // -------------------------------------------------------------------------
  test.describe('Switch Back to Dark Mode', () => {
    test('clicking moon button restores dark class on html', async ({ page }) => {
      await freshStart(page);

      // Switch to light first
      await lightButton(page).click();
      await page.waitForTimeout(300);
      expect(await isDarkMode(page)).toBe(false);

      // Switch back to dark
      await darkButton(page).click();
      await page.waitForTimeout(300);
      expect(await isDarkMode(page)).toBe(true);
    });

    test('dark mode restores dark CSS custom properties', async ({ page }) => {
      await freshStart(page);

      // Go to light
      await lightButton(page).click();
      await page.waitForTimeout(300);

      // Return to dark
      await darkButton(page).click();
      await page.waitForTimeout(300);

      const paneTabBg = await getCssVar(page, '--pane-tab-bg');
      expect(paneTabBg).toBe('#0d1117');

      const terminalBg = await getCssVar(page, '--terminal-bg');
      expect(terminalBg).toBe('#0d1117');

      const scrollbarThumb = await getCssVar(page, '--scrollbar-thumb');
      expect(scrollbarThumb).toBe('#30363d');
    });

    test('moon button is highlighted after switching back', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      await darkButton(page).click();
      await page.waitForTimeout(300);

      const moonClasses = await darkButton(page).getAttribute('class');
      expect(moonClasses).toContain('shadow-sm');

      const sunClasses = await lightButton(page).getAttribute('class');
      expect(sunClasses).not.toContain('shadow-sm');
    });
  });

  // -------------------------------------------------------------------------
  // 5. Default/System mode
  // -------------------------------------------------------------------------
  test.describe('Default (System) Mode', () => {
    test('clicking monitor button sets preference to system', async ({ page }) => {
      await freshStart(page);

      // Start from dark, click monitor (system/default)
      await defaultButton(page).click();
      await page.waitForTimeout(300);

      const stored = await getStoredColorMode(page);
      expect(stored).toBe('system');
    });

    test('monitor button is highlighted when system mode is active', async ({ page }) => {
      await freshStart(page);

      await defaultButton(page).click();
      await page.waitForTimeout(300);

      const monitorClasses = await defaultButton(page).getAttribute('class');
      expect(monitorClasses).toContain('shadow-sm');

      const sunClasses = await lightButton(page).getAttribute('class');
      const moonClasses = await darkButton(page).getAttribute('class');
      expect(sunClasses).not.toContain('shadow-sm');
      expect(moonClasses).not.toContain('shadow-sm');
    });

    test('system mode respects prefers-color-scheme: dark', async ({ page }) => {
      await freshStart(page);

      // Emulate dark system preference
      await page.emulateMedia({ colorScheme: 'dark' });

      await defaultButton(page).click();
      await page.waitForTimeout(300);

      expect(await isDarkMode(page)).toBe(true);
    });

    test('system mode respects prefers-color-scheme: light', async ({ page }) => {
      await freshStart(page);

      // Emulate light system preference
      await page.emulateMedia({ colorScheme: 'light' });

      await defaultButton(page).click();
      await page.waitForTimeout(300);

      expect(await isDarkMode(page)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Persistence across reload
  // -------------------------------------------------------------------------
  test.describe('Persistence', () => {
    test('light mode persists across reload', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);
      expect(await isDarkMode(page)).toBe(false);

      // Reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 15_000 });

      expect(await isDarkMode(page)).toBe(false);

      // The sun button should still be highlighted
      const sunClasses = await lightButton(page).getAttribute('class');
      expect(sunClasses).toContain('shadow-sm');
    });

    test('dark mode persists across reload', async ({ page }) => {
      await freshStart(page);

      // Switch to light, then back to dark explicitly
      await lightButton(page).click();
      await page.waitForTimeout(300);
      await darkButton(page).click();
      await page.waitForTimeout(300);

      expect(await isDarkMode(page)).toBe(true);

      // Reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 15_000 });

      expect(await isDarkMode(page)).toBe(true);

      const moonClasses = await darkButton(page).getAttribute('class');
      expect(moonClasses).toContain('shadow-sm');
    });

    test('system mode persists across reload', async ({ page }) => {
      await freshStart(page);

      await defaultButton(page).click();
      await page.waitForTimeout(300);

      const stored = await getStoredColorMode(page);
      expect(stored).toBe('system');

      // Reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 15_000 });

      const storedAfter = await getStoredColorMode(page);
      expect(storedAfter).toBe('system');

      // Monitor button should still be highlighted
      const monitorClasses = await defaultButton(page).getAttribute('class');
      expect(monitorClasses).toContain('shadow-sm');
    });

    test('localStorage stores the correct preference value', async ({ page }) => {
      await freshStart(page);

      // Check dark
      let stored = await getStoredColorMode(page);
      expect(stored).toBe('dark');

      // Switch to light
      await lightButton(page).click();
      await page.waitForTimeout(300);
      stored = await getStoredColorMode(page);
      expect(stored).toBe('light');

      // Switch to system
      await defaultButton(page).click();
      await page.waitForTimeout(300);
      stored = await getStoredColorMode(page);
      expect(stored).toBe('system');

      // Switch back to dark
      await darkButton(page).click();
      await page.waitForTimeout(300);
      stored = await getStoredColorMode(page);
      expect(stored).toBe('dark');
    });
  });

  // -------------------------------------------------------------------------
  // 7. Rapid switching and edge cases
  // -------------------------------------------------------------------------
  test.describe('Rapid Switching', () => {
    test('rapid cycling through all modes settles correctly', async ({ page }) => {
      await freshStart(page);

      // Cycle: dark -> light -> system -> dark -> light
      await lightButton(page).click();
      await page.waitForTimeout(100);
      await defaultButton(page).click();
      await page.waitForTimeout(100);
      await darkButton(page).click();
      await page.waitForTimeout(100);
      await lightButton(page).click();
      await page.waitForTimeout(300);

      // Should end in light mode
      expect(await isDarkMode(page)).toBe(false);
      const stored = await getStoredColorMode(page);
      expect(stored).toBe('light');

      // Only light button highlighted
      const sunClasses = await lightButton(page).getAttribute('class');
      expect(sunClasses).toContain('shadow-sm');
    });

    test('clicking the already-active button is a no-op', async ({ page }) => {
      await freshStart(page);

      // Dark is already active; click it again
      await darkButton(page).click();
      await page.waitForTimeout(300);

      expect(await isDarkMode(page)).toBe(true);
      const moonClasses = await darkButton(page).getAttribute('class');
      expect(moonClasses).toContain('shadow-sm');
    });
  });

  // -------------------------------------------------------------------------
  // 8. CSS variable integrity across themes
  // -------------------------------------------------------------------------
  test.describe('CSS Variables', () => {
    test('dark mode sets all expected CSS custom properties', async ({ page }) => {
      await freshStart(page);

      // One palette: the surface tokens match the terminal (#0d1117 / #161b22).
      for (const [token, value] of Object.entries(DARK_SURFACES)) {
        expect(await getCssVar(page, token), token).toBe(value);
      }
      expect(await getCssVar(page, '--pane-tab-bg')).toBe('#0d1117');
      expect(await getCssVar(page, '--pane-tab-border')).toBe('#21262d');
      expect(await getCssVar(page, '--pane-tab-active-bg')).toBe('#161b22');
      expect(await getCssVar(page, '--terminal-bg')).toBe('#0d1117');
      expect(await getCssVar(page, '--terminal-bar-bg')).toBe('#161b22');
      expect(await getCssVar(page, '--terminal-bar-border')).toBe('#30363d');
      expect(await getCssVar(page, '--scrollbar-track')).toBe('#0d1117');
      expect(await getCssVar(page, '--scrollbar-thumb')).toBe('#30363d');
      // Accents and text follow the theme's semantic tokens.
      await expectAlias(page, '--pane-tab-active-accent', '--ui-primary');
      await expectAlias(page, '--pane-tab-inactive-text', '--ui-text-muted');
      await expectAlias(page, '--terminal-accent', '--ui-primary');
      await expectAlias(page, '--terminal-danger', '--ui-error');
      await expectAlias(page, '--scrollbar-thumb-hover', '--ui-text-dimmed');
    });

    test('light mode sets all expected CSS custom properties', async ({ page }) => {
      await freshStart(page);

      await lightButton(page).click();
      await page.waitForTimeout(300);

      // None of the dark surfaces leak into light mode.
      for (const [token, value] of Object.entries(DARK_SURFACES)) {
        expect(await getCssVar(page, token), token).not.toBe(value);
      }
      await expectAlias(page, '--pane-tab-bg', '--ui-bg-muted');
      await expectAlias(page, '--pane-tab-border', '--ui-border-accented');
      await expectAlias(page, '--pane-tab-active-bg', '--ui-bg');
      await expectAlias(page, '--pane-tab-active-accent', '--ui-primary');
      await expectAlias(page, '--pane-tab-inactive-text', '--ui-text-muted');
      await expectAlias(page, '--terminal-bg', '--ui-bg');
      await expectAlias(page, '--terminal-bar-bg', '--ui-bg-muted');
      await expectAlias(page, '--terminal-bar-border', '--ui-border-accented');
      await expectAlias(page, '--terminal-accent', '--ui-primary');
      await expectAlias(page, '--terminal-danger', '--ui-error');
      await expectAlias(page, '--scrollbar-track', '--ui-bg-muted');
      await expectAlias(page, '--scrollbar-thumb', '--ui-border-accented');
      await expectAlias(page, '--scrollbar-thumb-hover', '--ui-text-dimmed');
    });

    test('CSS variables update when toggling between dark and light', async ({ page }) => {
      await freshStart(page);

      // Start in dark
      const darkTermBg = await getCssVar(page, '--terminal-bg');
      expect(darkTermBg).toBe('#0d1117');

      // Switch to light
      await lightButton(page).click();
      await page.waitForTimeout(300);
      const lightTermBg = await getCssVar(page, '--terminal-bg');
      expect(lightTermBg).not.toBe('#0d1117');
      expect(lightTermBg).toBe(await getCssVar(page, '--ui-bg'));

      // Switch back to dark
      await darkButton(page).click();
      await page.waitForTimeout(300);
      const darkTermBgAgain = await getCssVar(page, '--terminal-bg');
      expect(darkTermBgAgain).toBe('#0d1117');
    });
  });

  // -------------------------------------------------------------------------
  // 9. Theme toggle container styling
  // -------------------------------------------------------------------------
  test.describe('Toggle Container Styling', () => {
    test('the toggle sits on the elevated surface and is a named group', async ({ page }) => {
      await freshStart(page);
      const group = themeToggleGroup(page);
      expect(await group.getAttribute('class')).toContain('bg-elevated');
      await expect(group).toHaveAttribute('role', 'group');
      await expect(group).toHaveAttribute('aria-label', 'Theme');
    });

    test('the active button is raised on the default surface', async ({ page }) => {
      await freshStart(page);
      const classes = await darkButton(page).getAttribute('class');
      expect(classes).toContain('bg-default');
      expect(classes).toContain('shadow-sm');
    });

    test('the active button keeps the raised style in light mode', async ({ page }) => {
      await freshStart(page);
      await lightButton(page).click();
      await page.waitForTimeout(300);

      const classes = await lightButton(page).getAttribute('class');
      expect(classes).toContain('bg-default');
      expect(classes).toContain('shadow-sm');
      expect(await darkButton(page).getAttribute('class')).not.toContain('bg-default');
    });
  });

  // -------------------------------------------------------------------------
  // 10. Accessibility
  // -------------------------------------------------------------------------
  test.describe('Accessibility', () => {
    test('only the active theme button is marked as pressed', async ({ page }) => {
      await freshStart(page);
      await expect(darkButton(page)).toHaveAttribute('aria-pressed', 'true');
      await expect(defaultButton(page)).toHaveAttribute('aria-pressed', 'false');
      await expect(lightButton(page)).toHaveAttribute('aria-pressed', 'false');

      await lightButton(page).click();
      await expect(lightButton(page)).toHaveAttribute('aria-pressed', 'true');
      await expect(darkButton(page)).toHaveAttribute('aria-pressed', 'false');
      await expect(defaultButton(page)).toHaveAttribute('aria-pressed', 'false');
    });

    test('theme buttons are named after their mode', async ({ page }) => {
      await freshStart(page);
      const group = themeToggleGroup(page);
      await expect(group.getByRole('button', { name: 'Default theme' })).toHaveCount(1);
      await expect(group.getByRole('button', { name: 'White theme' })).toHaveCount(1);
      await expect(group.getByRole('button', { name: 'Dark theme' })).toHaveCount(1);
    });
  });
});
