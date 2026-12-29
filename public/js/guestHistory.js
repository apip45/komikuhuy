/**
 * ===========================================
 * AF-Komik V2 - Guest Reading History (localStorage)
 * ===========================================
 *
 * Lightweight client-side reading history for guest (not logged-in) users.
 * Stores up to 20 recently read comics and up to 200 read chapter slugs per comic.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.AFGuestHistory = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const STORAGE_KEY = 'af_guest_history';
  const MAX_ITEMS = 20;
  const MAX_READ_CHAPTERS = 200;

  function getStorage() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return null;
      return localStorage;
    } catch (e) {
      return null;
    }
  }

  function normalizeSlug(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  function getAll() {
    const storage = getStorage();
    if (!storage) return [];

    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(item => item && typeof item.comicParam === 'string' && typeof item.chapterParam === 'string')
        .sort((a, b) => (Number(b.lastReadAt) || 0) - (Number(a.lastReadAt) || 0));
    } catch (e) {
      return [];
    }
  }

  function persist(items) {
    const storage = getStorage();
    if (!storage) return false;

    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS)));
      return true;
    } catch (e) {
      return false;
    }
  }

  function getByComic(comicParam) {
    const key = normalizeSlug(comicParam);
    if (!key) return null;
    return getAll().find(item => normalizeSlug(item.comicParam) === key) || null;
  }

  function save(payload) {
    if (!payload || typeof payload !== 'object') return null;

    const comicParam = normalizeSlug(payload.comicParam);
    const chapterParam = normalizeSlug(payload.chapterParam);
    if (!comicParam || !chapterParam) return null;

    const list = getAll();
    const existingIndex = list.findIndex(item => normalizeSlug(item.comicParam) === comicParam);
    const existing = existingIndex >= 0 ? list[existingIndex] : null;

    const prevChapters = existing && Array.isArray(existing.readChapters)
      ? existing.readChapters.map(normalizeSlug).filter(Boolean)
      : [];

    const chapterSet = new Set([chapterParam, ...prevChapters]);
    const readChapters = Array.from(chapterSet).slice(0, MAX_READ_CHAPTERS);

    const entry = {
      comicParam,
      comicTitle: typeof payload.comicTitle === 'string' && payload.comicTitle.trim()
        ? payload.comicTitle.trim()
        : (existing ? existing.comicTitle : comicParam),
      comicThumbnail: typeof payload.comicThumbnail === 'string' && payload.comicThumbnail.trim()
        ? payload.comicThumbnail.trim()
        : (existing ? existing.comicThumbnail : ''),
      chapterParam,
      chapterLabel: typeof payload.chapterLabel === 'string' && payload.chapterLabel.trim()
        ? payload.chapterLabel.trim()
        : chapterParam,
      readChapters,
      lastReadAt: Date.now()
    };

    if (existingIndex >= 0) {
      list.splice(existingIndex, 1);
    }
    list.unshift(entry);

    persist(list.slice(0, MAX_ITEMS));
    return entry;
  }

  function remove(comicParam) {
    const key = normalizeSlug(comicParam);
    if (!key) return false;
    const list = getAll();
    const filtered = list.filter(item => normalizeSlug(item.comicParam) !== key);
    if (filtered.length === list.length) return false;
    return persist(filtered);
  }

  function clear() {
    const storage = getStorage();
    if (!storage) return false;
    try {
      storage.removeItem(STORAGE_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }

  return {
    STORAGE_KEY,
    MAX_ITEMS,
    MAX_READ_CHAPTERS,
    getAll,
    getByComic,
    save,
    remove,
    clear
  };
});
