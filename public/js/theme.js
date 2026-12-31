/**
 * ===========================================
 * AF-Komik V2 - Dual Theme Controller
 * ===========================================
 *
 * Manages Light / Dark mode toggling across public, reader,
 * and admin views with localStorage persistence and OS fallback.
 *
 * Exposes: window.AFTheme
 */

(function () {
  'use strict';

  var STORAGE_KEY = 'af-theme';
  var THEME_COLORS = {
    dark: '#060a13',
    light: '#f3f7fd',
    readerDark: '#04060b',
    readerLight: '#eef3fa'
  };

  function readStoredTheme() {
    try {
      var saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch (err) {
      // Ignore storage errors (private mode / blocked storage)
    }
    return null;
  }

  function normalizeTheme(value) {
    return value === 'light' ? 'light' : 'dark';
  }

  function getTheme() {
    var root = document.documentElement;
    if (root.dataset && (root.dataset.theme === 'light' || root.dataset.theme === 'dark')) {
      return root.dataset.theme;
    }
    return root.classList.contains('dark') ? 'dark' : 'light';
  }

  function updateThemeColorMeta(theme) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    var isReader = Boolean(document.body && document.body.dataset.readerPage === 'true');
    if (isReader) {
      meta.setAttribute('content', theme === 'dark' ? THEME_COLORS.readerDark : THEME_COLORS.readerLight);
    } else {
      meta.setAttribute('content', theme === 'dark' ? THEME_COLORS.dark : THEME_COLORS.light);
    }
  }

  function syncToggleButtons(theme) {
    var activeTheme = normalizeTheme(theme || getTheme());
    var isDark = activeTheme === 'dark';
    var nextLabel = isDark ? 'Beralih ke mode terang' : 'Beralih ke mode gelap';
    var shortLabel = isDark ? 'Mode Terang' : 'Mode Gelap';

    var buttons = document.querySelectorAll('[data-theme-toggle]');
    buttons.forEach(function (btn) {
      btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
      btn.setAttribute('aria-label', nextLabel);
      btn.setAttribute('title', nextLabel);

      var sunIcons = btn.querySelectorAll('.theme-icon-sun');
      var moonIcons = btn.querySelectorAll('.theme-icon-moon');
      sunIcons.forEach(function (el) {
        el.classList.toggle('hidden', !isDark);
      });
      moonIcons.forEach(function (el) {
        el.classList.toggle('hidden', isDark);
      });

      var labels = btn.querySelectorAll('[data-theme-label]');
      labels.forEach(function (el) {
        el.textContent = shortLabel;
      });
    });
  }

  function setTheme(theme, persist) {
    var normalized = normalizeTheme(theme);
    var shouldPersist = persist !== false;
    var root = document.documentElement;

    root.classList.add('theme-switching');
    root.classList.toggle('dark', normalized === 'dark');
    root.dataset.theme = normalized;

    updateThemeColorMeta(normalized);

    if (shouldPersist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, normalized);
      } catch (err) {
        // Ignore storage errors
      }
    }

    syncToggleButtons(normalized);

    void root.offsetWidth;
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(function () {
        root.classList.remove('theme-switching');
      });
    } else {
      root.classList.remove('theme-switching');
    }

    try {
      window.dispatchEvent(new CustomEvent('af:themechange', {
        detail: { theme: normalized }
      }));
    } catch (err) {
      // Ignore CustomEvent issues in legacy browsers
    }

    return normalized;
  }

  function toggleTheme() {
    return setTheme(getTheme() === 'dark' ? 'light' : 'dark', true);
  }

  function bindToggleButtons() {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    buttons.forEach(function (btn) {
      if (btn.dataset.themeBound === 'true') return;
      btn.dataset.themeBound = 'true';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        toggleTheme();
      });
    });
    syncToggleButtons(getTheme());
    updateThemeColorMeta(getTheme());
  }

  function watchSystemPreference() {
    if (!window.matchMedia) return;
    var mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    var handleChange = function (event) {
      if (readStoredTheme() !== null) return;
      setTheme(event.matches ? 'dark' : 'light', false);
    };

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(handleChange);
    }
  }

  window.AFTheme = {
    STORAGE_KEY: STORAGE_KEY,
    getTheme: getTheme,
    setTheme: setTheme,
    toggleTheme: toggleTheme,
    syncToggleButtons: syncToggleButtons
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      bindToggleButtons();
      watchSystemPreference();
    });
  } else {
    bindToggleButtons();
    watchSystemPreference();
  }
})();
