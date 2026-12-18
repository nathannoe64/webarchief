// Snapshot-nabewerking: verwijdert betaalmuur-/abonneeroverlays direct, maakt verborgen
// artikeltekst zichtbaar en maakt eventuele overige sluitknoppen (kruisjes) zonder JS werkend.

const OVERLAY_CSS = `
.wa-dismiss-toggle { display: none !important; }
.wa-dismiss-toggle:checked + * { display: none !important; }
.wa-dismiss-trigger { cursor: pointer !important; }
html,
body {
  overflow: visible !important;
  overflow-x: visible !important;
  overflow-y: visible !important;
  overscroll-behavior: auto !important;
  height: auto !important;
  max-height: none !important;
  scrollbar-width: auto !important;
}
html:not(:has(.wa-dismiss-toggle:not(:checked))) [data-wa-backdrop="1"] {
  display: none !important;
}
[data-wa-unhide="1"] {
  display: block !important;
  opacity: 1 !important;
  visibility: visible !important;
  max-height: none !important;
  filter: none !important;
  -webkit-filter: none !important;
  overflow: visible !important;
}
[data-wa-hide="1"] {
  display: none !important;
}
`.trim();

const CLOSE_ATTR_RE = /\b(sluit|sluiten|close|dismiss|verberg|kruisje)\b/i;
const CLOSE_TOKEN_RE = /(^|[-_/])(close|sluit|dismiss)([-_]|$)/i;
const PAYWALL_TEXT_RE = /\b(abonneer|abonnement|betaalmuur|subscribe|subscription|krijg toegang)\b/i;

function isPaywallOverlay($, el) {
  const $el = $(el);
  if ($el.is('aside[data-test-id^="temptation-PAGE_"]') || $el.find('.tm--top-cover-paywall').length || $el.is('.tm--top-cover-paywall')) {
    return true;
  }
  const clsId = (($el.attr('class') || '') + ' ' + ($el.attr('id') || '')).toLowerCase();
  if (/paywall|abonne|subscribe/.test(clsId)) return true;
  if ($el.is('aside[data-module="temptation-module"]') && PAYWALL_TEXT_RE.test($el.text())) return true;
  return false;
}

// Verwijdert bekende betaalmuur-/abonneeroverlays en inline betaalblokken rechtstreeks.
function removePaywallPrompts($) {
  let removed = false;

  // 1. Paginabrede abonneer-overlays en DPG temptation overlays weghalen.
  $('aside[data-test-id^="temptation-PAGE_"], aside[data-module="temptation-module"], .tm--overlay, [data-wa-overlay="1"]').each((_, el) => {
    const $el = $(el);
    if ($el.closest('html').length === 0) return;
    if ($el.find('main, #article-content, [role="main"]').length) return;
    if (isPaywallOverlay($, el)) {
      $el.prev('.wa-dismiss-toggle').remove();
      $el.remove();
      removed = true;
    }
  });

  // 2. Verborgen artikelinhoud onder betaalmuren tonen.
  let hasPaywallBody = $('[data-wa-unhide="1"]').length > 0;
  $('.paywall').each((_, el) => {
    const $el = $(el);
    if ($el.is('aside, .tm, [class*="tm--"]')) return;
    $el.attr('data-wa-unhide', '1');
    hasPaywallBody = true;
  });

  // 3. Inline abonneerblokken in het artikel weghalen zodra er betaalmuurinhoud is (of DPG inline paywall).
  const inlineSel = 'aside[data-test-id="temptation-ARTICLE_INLINE_NO_INTRO"], aside[data-temptation-position="ARTICLE_INLINE_NO_INTRO"]';
  if (hasPaywallBody || $(inlineSel).length) {
    $(inlineSel).each((_, el) => {
      $(el).remove();
      removed = true;
    });
  }

  // 4. Eventuele losse backdrop en modal-vergrendelingsklassen weghalen als er betaalmuur-overlays weg zijn.
  if (removed) {
    $('[data-wa-backdrop="1"]').remove();
    $('html').removeClass('js-tm-backdrop-active js-tm-overflow-scroll-active');
    $('body').removeClass('js-tm-backdrop-active');
  }

  return removed || hasPaywallBody;
}

// Herkent overige overlays (zoals cookiebanners/pop-ups) met sluitknop.
function markFallbackOverlays($) {
  if ($('[data-wa-overlay="1"]').length) return;

  const candidates = [];
  $('aside[data-test-id^="temptation-PAGE_"], aside[data-module="temptation-module"], .tm--overlay').each((_, el) => {
    const $el = $(el);
    if (!$el.find('.tm-close, .fjs-tm-close, [aria-label*="sluit" i], [aria-label*="close" i]').length) return;
    if (!$el.is('.tm--overlay') && !$el.find('.tm--overlay').length) return;
    candidates.push(el);
  });

  const outer = candidates.filter((el) => !candidates.some((other) => other !== el && $.contains(other, el)));
  for (const el of outer) {
    const $el = $(el);
    $el.attr('data-wa-overlay', '1');
    $el.find('button, a, [role="button"]').each((_, btn) => {
      const $b = $(btn);
      const cls = $b.attr('class') || '';
      const label = ($b.attr('aria-label') || '') + ' ' + ($b.attr('title') || '');
      const gtm = $b.attr('data-gtm') || '';
      const text = $b.text().trim();
      if (
        $b.hasClass('tm-close') ||
        $b.hasClass('fjs-tm-close') ||
        CLOSE_ATTR_RE.test(label) ||
        CLOSE_TOKEN_RE.test(cls) ||
        CLOSE_TOKEN_RE.test(gtm) ||
        /^[×✕✖✗]$/.test(text)
      ) {
        $b.attr('data-wa-close', '1');
      }
    });
  }
}

// Verwijdert betaalmuren direct en maakt resterende sluitknoppen zonder JS klikbaar.
function enhance($) {
  if ($('#wa-dismiss-style').length) return false;

  const paywallCleaned = removePaywallPrompts($);
  markFallbackOverlays($);

  const overlays = $('[data-wa-overlay="1"]').toArray()
    .filter((el, _, all) => !all.some((other) => other !== el && $.contains(other, el)));

  let count = $('.wa-dismiss-toggle').length;
  for (const overlay of overlays) {
    const $overlay = $(overlay);
    const triggers = $overlay.find('[data-wa-close="1"]').toArray()
      .filter((btn, _, all) => !all.some((other) => other !== btn && $.contains(other, btn)));

    if (!triggers.length) continue;

    let id;
    const $prev = $overlay.prev();
    if ($prev.hasClass('wa-dismiss-toggle') && $prev.attr('id')) {
      id = $prev.attr('id');
    } else {
      count++;
      id = `wa-close-${count}`;
      $overlay.before(`<input type="checkbox" id="${id}" class="wa-dismiss-toggle">`);
    }

    for (const btn of triggers) {
      const $btn = $(btn);
      btn.tagName = 'label';
      $btn.attr('for', id);
      $btn.attr('role', 'button');
      if (!$btn.attr('tabindex')) $btn.attr('tabindex', '0');
      $btn.addClass('wa-dismiss-trigger');
      for (const attr of ['href', 'target', 'type', 'disabled', 'form', 'formaction', 'formmethod']) {
        $btn.removeAttr(attr);
      }
    }
  }

  if (count > 0) {
    $('html').removeClass('js-tm-backdrop-active js-tm-overflow-scroll-active');
    $('body').removeClass('js-tm-backdrop-active');
  }

  const hasChanges = paywallCleaned || count > 0 || $('[data-wa-unhide="1"], [data-wa-hide="1"]').length > 0;
  if (!hasChanges) return false;

  const $head = $('head');
  if ($head.length) {
    $head.append(`<style id="wa-dismiss-style">\n${OVERLAY_CSS}\n</style>`);
  } else {
    $.root().prepend(`<style id="wa-dismiss-style">\n${OVERLAY_CSS}\n</style>`);
  }
  return true;
}

module.exports = { enhance };
