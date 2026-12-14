// A link that carries how the page is set up, not only which world is on it.
//
// The world already travels in the hash (writeHash in main.js). The view
// settings -- surface maps or procedural, detail, atmosphere, renderer, and in
// the builds that have them clouds, panning speed, fast physics and auto-ease --
// travel in the query string, which is where every one of their readers already
// looks (`?graphics=procedural`, `?quality=low`, ...). Nothing writes them into
// the address bar while you play; the link is made on demand by the 🔗 button,
// so the bar stays as short as the world it shows.
//
// Pure apart from `followInUrl` and `copyText`, so tools/reviewcheck.mjs can
// test the round trip in node.

// Every query key this module owns. A link starts from none of them, so a
// stale `?renderer=software` in the sender's own bar is not passed on unless
// it is still the renderer in use.
export const SETTING_KEYS = ['graphics', 'quality', 'atmosphere', 'renderer', 'clouds', 'pan', 'fast', 'ease'];

// The query value a reader sees, lower-cased; '' when absent.
export function urlSetting(key, search = (typeof location !== 'undefined' ? location.search : '')) {
  return (new URLSearchParams(search).get(key) || '').toLowerCase();
}

// The link: this page, the given settings as the query, the world as the hash.
// Other query keys (?selftest, ...) are dropped: they describe the sender's
// session, not the configuration.
export function shareUrl(href, settings) {
  const u = new URL(href);
  u.search = '';
  for (const k of SETTING_KEYS) {
    const v = settings[k];
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  return u.href;
}

// When a control changes a setting that the address bar also names, rewrite
// that one value so the bar does not lie. Without this, opening a link with
// `?graphics=procedural`, switching to the surface maps and then changing
// renderer put the procedural globe back, because the swap re-reads the URL.
// A key the bar does not carry is left out: the bar only gets shorter.
export function followInUrl(key, value,
  loc = (typeof location !== 'undefined' ? location : null),
  hist = (typeof history !== 'undefined' ? history : null)) {
  if (!loc || !hist || !hist.replaceState) return;
  const q = new URLSearchParams(loc.search);
  if (!q.has(key)) return;
  if (value === undefined || value === null || value === '') q.delete(key);
  else q.set(key, String(value));
  const s = q.toString();
  hist.replaceState(null, '', loc.pathname + (s ? '?' + s : '') + (loc.hash || ''));
}

// Put text on the clipboard. The async API needs a secure context and a user
// gesture; where it is missing or refused, fall back to a selected textarea
// and execCommand. Resolves true when the text was copied.
export async function copyText(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  try {
    if (typeof document === 'undefined' || !document.createElement) return false;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch { return false; }
}
