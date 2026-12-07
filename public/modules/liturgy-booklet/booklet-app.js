// NOTE: this ~5,500-line file is a candidate for decomposition (state/store,
// migrate, renderers, paginator, pdf export, ui) + undo, but it is a complex
// renderer with no tests - split incrementally and keep the v8 project
// schema. Known rough edges: silent localStorage-quota autosave failure with
// big base64 images; one Chrome per PDF request (no queue). See AGENTS.md.
(function () {
  'use strict';

  const SCHEMA_VERSION = 8;
  const STORAGE_KEY = 'liturgyBooklet_autosave_v8';
  const DEFAULT_BOOKLET_MARGIN_MM = 16;
  const DEFAULT_SECTION_GAP_AFTER_MM = 8;
  const DEFAULT_PAGE_NUMBER_V_MM = 8;
  const DEFAULT_PAGE_NUMBER_H_MM = 12;
  const DEFAULT_PAGE_NUMBER_SIZE_PT = 9;
  const DEFAULT_LIST_INDENT_EM = 1.65;
  const DEFAULT_BLOCK_FONT_SCALE = 1;
  const GAP_FLEX_PX = 4;
  const MARGIN_TOLERANCE_PX = 10;
  const LINE_H_PX = 23.2;
  var BOOKLET_FOOTER_RESERVE_PX = 30;
  var sessionIsAdmin = false;

  /**
   * Curated Google Fonts for the booklet body & title typeface picker.
   * Each key is the Google Fonts family name (used as the stored value and CSS
   * family name).  `category` provides the generic CSS fallback.
   */
  const BOOKLET_FONTS = {
    'Crimson Text':        'serif',
    'EB Garamond':         'serif',
    'Cormorant Garamond':  'serif',
    'Lora':                'serif',
    'Libre Baskerville':   'serif',
    'Merriweather':        'serif',
    'Spectral':            'serif',
    'Source Serif 4':      'serif',
    'Noto Serif':          'serif',
    'Alegreya':            'serif',
    'Cardo':               'serif',
    'Gentium Plus':        'serif',
    'Playfair Display':    'serif',
    'Old Standard TT':     'serif',
    'Gelasio':             'serif',
    'Tinos':               'serif',
    'Open Sans':           'sans-serif',
    'Lato':                'sans-serif',
    'Inter':               'sans-serif',
    'Roboto':              'sans-serif',
    'Noto Sans':           'sans-serif',
    'Arimo':               'sans-serif',
    'Fira Sans':           'sans-serif',
    'Montserrat':          'sans-serif',
    'Courier Prime':       'monospace',
    'Cousine':             'monospace',
    'Source Code Pro':     'monospace',
  };

  const BOOKLET_DEFAULT_FONT = 'Crimson Text';

  /** Derive the BOOKLET_FONT_STACKS lookup from BOOKLET_FONTS. */
  const BOOKLET_FONT_STACKS = {};
  Object.keys(BOOKLET_FONTS).forEach(function (f) {
    BOOKLET_FONT_STACKS[f] = "'" + f + "', " + BOOKLET_FONTS[f];
  });

  /** Map pre-v9 system-font keys → Google Font equivalents. */
  const LEGACY_FONT_KEY_MAP = {
    georgia:   'Gelasio',
    times:     'Tinos',
    palatino:  'Lora',
    garamond:  'EB Garamond',
    arial:     'Arimo',
    verdana:   'Open Sans',
    trebuchet: 'Fira Sans',
    tahoma:    'Noto Sans',
    courier:   'Cousine',
  };

  /** Resolve a legacy system-font key to a Google Font family name. */
  function migrateFontKey(key) {
    if (BOOKLET_FONT_STACKS[key] != null) return key;
    return LEGACY_FONT_KEY_MAP[key] || BOOKLET_DEFAULT_FONT;
  }

  /** Get the CSS font-family stack for a given family name. */
  function fontStackFor(family) {
    return BOOKLET_FONT_STACKS[family] || "'" + family + "', serif";
  }

  function chantFontKeyFor(block) {
    const key = block && block.chantTextFont;
    if (key && key !== 'body' && BOOKLET_FONT_STACKS[key] != null) return key;
    return state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT;
  }

  /** ABC lyrics/titles: per-block face, or the booklet body font. */
  function abcFontKeyFor(block) {
    var key = block && block.abcTextFont;
    if (key && key !== 'body' && BOOKLET_FONT_STACKS[key] != null) return key;
    return state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT;
  }

  /**
   * Ensure the self-hosted booklet font stylesheet is present.
   * All picker faces live in /modules/liturgy-booklet/fonts/booklet-fonts.css
   * (same-origin woff2) so Puppeteer PDF export embeds them as TrueType CID
   * rather than Type3 — Google Fonts at render time printed faint/wobbly.
   * The `family` argument is kept for call-site compatibility; loading is
   * all-or-nothing via the shared sheet (already linked from index.html).
   */
  function loadGoogleFont(family) {
    void family;
    var id = 'booklet-fonts-local';
    if (document.getElementById(id)) return;
    var link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = '/modules/liturgy-booklet/fonts/booklet-fonts.css';
    document.head.appendChild(link);
  }

  function parseBoundedNumber(raw, min, max, fallback) {
    const n = parseFloat(String(raw).trim().replace(',', '.'));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  /** @type {{ schemaVersion: number, projectTitle: string, settings: object, blocks: object[] }} */
  let state = {
    schemaVersion: SCHEMA_VERSION,
    projectTitle: '',
    settings: {
      pageSize: 'A4',
      marginMm: DEFAULT_BOOKLET_MARGIN_MM,
      marginTopMm: DEFAULT_BOOKLET_MARGIN_MM,
      marginBottomMm: DEFAULT_BOOKLET_MARGIN_MM,
      marginLeftMm: DEFAULT_BOOKLET_MARGIN_MM,
      marginRightMm: DEFAULT_BOOKLET_MARGIN_MM,
      sectionGapMm: DEFAULT_SECTION_GAP_AFTER_MM,
      gapTolerancePx: GAP_FLEX_PX,
      marginTolerancePx: MARGIN_TOLERANCE_PX,
      minOrphanLines: 3,
      descClipPx: 3,
      ascClipPx: 3,
      pdfClipSafetyPx: 2,
      dropCapOffsetEm: 0.05,
      listIndentEm: DEFAULT_LIST_INDENT_EM,
      previewDisplay: 'scroll',
      fontFamilyKey: BOOKLET_DEFAULT_FONT,
      rubricColor: '#8b1538',
      liturgicalSymbolColor: '#000000',
      autoHyphenate: true,
      pageNumbers: 'off',
      pageNumberStart: 1,
      pageNumberSkipFirst: false,
      pageNumberVMm: DEFAULT_PAGE_NUMBER_V_MM,
      pageNumberHMm: DEFAULT_PAGE_NUMBER_H_MM,
      pageNumberSizePt: DEFAULT_PAGE_NUMBER_SIZE_PT,
      pageNumberColor: '#000000',
    },
    blocks: [],
  };

  function getDefaultState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      projectTitle: '',
      settings: {
        pageSize: 'A4',
        marginMm: DEFAULT_BOOKLET_MARGIN_MM,
        marginTopMm: DEFAULT_BOOKLET_MARGIN_MM,
        marginBottomMm: DEFAULT_BOOKLET_MARGIN_MM,
        marginLeftMm: DEFAULT_BOOKLET_MARGIN_MM,
        marginRightMm: DEFAULT_BOOKLET_MARGIN_MM,
        sectionGapMm: DEFAULT_SECTION_GAP_AFTER_MM,
        gapTolerancePx: GAP_FLEX_PX,
        marginTolerancePx: MARGIN_TOLERANCE_PX,
        minOrphanLines: 3,
        descClipPx: 3,
        ascClipPx: 3,
        pdfClipSafetyPx: 2,
        dropCapOffsetEm: 0.05,
        listIndentEm: DEFAULT_LIST_INDENT_EM,
        previewDisplay: 'scroll',
        fontFamilyKey: BOOKLET_DEFAULT_FONT,
        rubricColor: '#8b1538',
        liturgicalSymbolColor: '#000000',
        autoHyphenate: true,
        pageNumbers: 'off',
        pageNumberStart: 1,
        pageNumberSkipFirst: false,
        pageNumberVMm: DEFAULT_PAGE_NUMBER_V_MM,
        pageNumberHMm: DEFAULT_PAGE_NUMBER_H_MM,
        pageNumberSizePt: DEFAULT_PAGE_NUMBER_SIZE_PT,
        pageNumberColor: '#000000',
      },
      blocks: [],
    };
  }

  var PAGE_NUMBER_POSITIONS = ['off', 'footer-center', 'footer-outer', 'header-center', 'header-outer'];

  function getPageNumberConfig() {
    var pos = String(state.settings.pageNumbers || 'off');
    if (PAGE_NUMBER_POSITIONS.indexOf(pos) < 0) pos = 'off';
    var start = parseInt(state.settings.pageNumberStart, 10);
    if (!Number.isFinite(start) || start < 1) start = 1;
    return {
      position: pos,
      start: start,
      skipFirst: !!state.settings.pageNumberSkipFirst,
    };
  }

  /**
   * Whether this physical page advances the printed page-number sequence.
   * Cover (skipFirst), blank pages, and explicit front-matter breaks do not.
   */
  function pageCountsInSequence(pageEl, pageIdx) {
    var cfg = getPageNumberConfig();
    if (cfg.skipFirst && pageIdx === 0) return false;
    if (!pageEl) return true;
    if (pageEl.dataset.blankPage === 'true') return false;
    if (pageEl.dataset.excludeFromCount === 'true') return false;
    return true;
  }

  /**
   * The number printed on page pageIdx (0-based), or null when numbering is
   * off / suppressed for that page. Shared by the preview stamp and the PDF
   * manifest so edition pages merged server-side get the same sequence.
   * `pageEls` (optional) is the full page list — needed so unnumbered
   * front-matter pages can be excluded from the count.
   */
  function pageNumberFor(pageIdx, pageEl, pageEls) {
    var cfg = getPageNumberConfig();
    if (cfg.position === 'off') return null;
    if (cfg.skipFirst && pageIdx === 0) return null;
    if (pageEl && pageEl.dataset.blankPage === 'true') return null;
    if (pageEl && pageEl.dataset.suppressPageNumber === 'true') return null;
    if (pageEl && pageEl.dataset.excludeFromCount === 'true') return null;
    var countedBefore = 0;
    var pages = Array.isArray(pageEls) ? pageEls : [];
    for (var i = 0; i < pageIdx; i++) {
      if (pageCountsInSequence(pages[i], i)) countedBefore++;
    }
    if (!pageCountsInSequence(pageEl, pageIdx)) return null;
    return cfg.start + countedBefore;
  }

  /** Stamp .booklet-page-number divs onto rendered pages (preview + export HTML). */
  function applyPageNumbers(pageDivs) {
    var cfg = getPageNumberConfig();
    pageDivs.forEach(function (page) {
      var old = page.querySelector('.booklet-page-number');
      if (old) old.remove();
    });
    if (cfg.position === 'off') return;
    var isFooter = cfg.position.indexOf('footer') === 0;
    var isCenter = cfg.position.indexOf('center') > 0;
    // Distance of the number from the page edge, set independently of the
    // body margins so numbers can sit out in the margin area.
    var vMm = getSetting('pageNumberVMm', DEFAULT_PAGE_NUMBER_V_MM);
    var hMm = getSetting('pageNumberHMm', DEFAULT_PAGE_NUMBER_H_MM);
    pageDivs.forEach(function (page, idx) {
      var n = pageNumberFor(idx, page, pageDivs);
      if (n == null) return;
      var el = document.createElement('div');
      el.className = 'booklet-page-number' + (isCenter ? ' booklet-page-number--center' : '');
      el.textContent = String(n);
      el.style[isFooter ? 'bottom' : 'top'] = vMm + 'mm';
      if (!isCenter) {
        // Outer edge: odd page numbers sit recto (right), even verso (left).
        el.style[n % 2 === 1 ? 'right' : 'left'] = hMm + 'mm';
      }
      page.appendChild(el);
    });
  }

  function hasUnsavedWork() {
    return state.blocks.length > 0 || (state.projectTitle && state.projectTitle.trim() !== '');
  }

  function resetToNewProject() {
    state = getDefaultState();
    selectedBlockId = null;
    applyCssVars();
    syncControlsFromState();
    scheduleAutosave();
    renderBlockList();
    renderEditor();
    scheduleRenderPreview();
  }

  function getSetting(key, fallback) {
    var v = state.settings[key];
    return v != null && Number.isFinite(Number(v)) ? Number(v) : fallback;
  }

  let selectedBlockId = null;
  let autosaveTimer = null;
  let previewToken = 0;
  let chantSvgStyleScope = 0;
  /** @type {HTMLElement[]} */
  let exportPageElements = [];
  let bookletSpreadIndex = 0;
  /** @type {{ left: number, right: number }[]} */
  let bookletSpreadViews = [];
  let bookletWheelAccum = 0;
  let lastBookletSpreadPageCount = -1;
  /** @type {AbortController | null} */
  let editionSearchAbort = null;
  let renderPreviewTimer = null;
  let layoutStale = false;
  let autoRefresh = true;
  let scrollToBlockAfterRender = false;
  // Render caches, all bounded to one slot per live block and pruned at the end
  // of every buildFlowList call.
  // chantRenderCache: blockId → { sig, lines: HTMLElement[] (pristine clones) }
  const chantRenderCache = new Map();
  // abcRenderCache: blockId → { sig, svgs: SVGElement[] (pristine clones) }
  const abcRenderCache = new Map();
  // editionRenderCache: blockId → { sig, els: HTMLElement[] (pristine clones) }
  const editionRenderCache = new Map();
  // flowHeightCache: '<blockId>#<slot>' → { sig, h, header, footer }
  // Avoids measureInContext / measureBlockOffsets reflows for unchanged items.
  const flowHeightCache = new Map();

  function markLayoutStale() {
    layoutStale = true;
    var btn = document.getElementById('btnRefreshLayout');
    if (btn) btn.classList.add('btn-warning');
    if (btn) btn.classList.remove('btn-primary');
    if (autoRefresh) scheduleRenderPreview();
  }

  function markLayoutFresh() {
    layoutStale = false;
    var btn = document.getElementById('btnRefreshLayout');
    if (btn) btn.classList.remove('btn-warning');
    if (btn) btn.classList.add('btn-primary');
    clearPreviewHiddenOverlays();
  }

  function syncPreviewHiddenOverlays() {
    var root = document.getElementById('previewPages');
    if (!root) return;
    var hiddenIds = {};
    state.blocks.forEach(function (b) { if (b.hidden) hiddenIds[b.id] = true; });
    root.querySelectorAll('[data-block-id]').forEach(function (el) {
      el.classList.toggle('booklet-preview-hidden', !!hiddenIds[el.dataset.blockId]);
    });
  }

  function clearPreviewHiddenOverlays() {
    var root = document.getElementById('previewPages');
    if (!root) return;
    root.querySelectorAll('.booklet-preview-hidden').forEach(function (el) {
      el.classList.remove('booklet-preview-hidden');
    });
  }

  function scheduleRenderPreview() {
    if (renderPreviewTimer) clearTimeout(renderPreviewTimer);
    renderPreviewTimer = setTimeout(function () {
      renderPreviewTimer = null;
      renderPreview();
      markLayoutFresh();
    }, 250);
  }

  function deferRenderPreview() {
    markLayoutStale();
  }

  function scrollPreviewToBlock(blockId) {
    if (!blockId) return;
    var display = state.settings.previewDisplay;
    if (display === 'booklet') {
      var pageIdx = -1;
      for (var i = 0; i < exportPageElements.length; i++) {
        if (exportPageElements[i].querySelector('[data-block-id="' + blockId + '"]')) {
          pageIdx = i;
          break;
        }
      }
      if (pageIdx < 0) return;
      for (var s = 0; s < bookletSpreadViews.length; s++) {
        var v = bookletSpreadViews[s];
        if (v.left === pageIdx || v.right === pageIdx) {
          bookletSpreadIndex = s;
          var host = document.querySelector('.booklet-spread-host');
          if (host) {
            updateBookletSpreadDisplay(host, exportPageElements, bookletSpreadViews, s);
            scaleBookletSpread(host);
            if (host._syncNav) host._syncNav();
          }
          break;
        }
      }
    } else {
      var root = document.getElementById('previewPages');
      if (!root) return;
      var target = root.querySelector('[data-block-id="' + blockId + '"]');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function uid() {
    return 'b_' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  }

  function resolvePdfUrl(url) {
    const s = String(url || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('//')) return window.location.protocol + s;
    if (s.startsWith('/')) return window.location.origin + s;
    return s;
  }

  function safeFilenameBase(title, fallback) {
    let s = String(title || '').trim();
    s = s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    s = s.slice(0, 80);
    return s || fallback;
  }

  function normalizeEditionPdfBlock(b) {
    if (b.type !== 'edition_pdf') return b;
    const out = { ...b };
    delete out.catalogueEditionId;
    if (out.catalogueEditorName === undefined) out.catalogueEditorName = '';
    if (out.catalogueGroupTitle === undefined) out.catalogueGroupTitle = '';
    if (out.catalogueSourceUrl === undefined) out.catalogueSourceUrl = null;
    return out;
  }

  function collectCatalogueEditionCredits(blocks) {
    const names = new Set();
    (blocks || []).forEach(function (b) {
      if (b.type !== 'edition_pdf') return;
      const n = String(b.catalogueEditorName || '').trim();
      if (n) names.add(n);
    });
    return Array.from(names).sort(function (a, b2) {
      return a.localeCompare(b2);
    });
  }

  function bookletFooterReservePx() {
    if (sessionIsAdmin) {
      return collectCatalogueEditionCredits(state.blocks).length ? BOOKLET_FOOTER_RESERVE_PX : 0;
    }
    return BOOKLET_FOOTER_RESERVE_PX;
  }

  function appendCreditsFooterToLastPage(pageDivs) {
    if (!pageDivs.length) return;
    const credits = collectCatalogueEditionCredits(state.blocks);
    var creditsText = '';
    if (credits.length) {
      creditsText = 'Edition credits: ' + escapeHtml(credits.join(', ')) + '.';
    }
    if (sessionIsAdmin && !creditsText) return;

    const last = pageDivs[pageDivs.length - 1];
    const inner = last.querySelector('.page-inner-flow');
    if (!inner) return;
    const old = inner.querySelector('.booklet-export-footer');
    if (old) old.remove();
    const footer = document.createElement('div');
    footer.className = 'booklet-export-footer';
    footer.style.paddingTop = '0.4rem';
    footer.style.fontSize = '7.5pt';
    footer.style.lineHeight = '1.35';
    footer.style.color = '#6c757d';
    footer.style.textAlign = 'center';
    if (sessionIsAdmin) {
      footer.innerHTML = creditsText;
    } else {
      footer.innerHTML = 'Generated at <a href="https://polyphonydatabase.com" style="color:#6c757d;text-decoration:underline">PolyphonyDatabase.com</a>' +
        (creditsText ? ' ' + creditsText : '');
    }
    inner.appendChild(footer);
  }

  async function fetchEditionSearchResults(query, signal) {
    const params = new URLSearchParams({
      page: 1,
      page_size: 25,
      title: query,
      has_editions: 'true',
    });
    const r = await fetch('/api/search/groups?' + params.toString(), { signal });
    if (!r.ok) throw new Error('Search failed');
    return r.json();
  }

  function formatEditionSearchMeta(g) {
    const parts = [];
    if (g.composer_display) parts.push(String(g.composer_display));
    const tone = g.tone;
    if (tone != null) {
      const ts = Array.isArray(tone) ? tone.filter(Boolean).join(', ') : String(tone);
      if (ts) parts.push('Tone(s): ' + ts);
    }
    const fn = g.function_names;
    if (Array.isArray(fn) && fn.length) {
      parts.push(
        'Type: ' + fn.slice(0, 5).join('; ') + (fn.length > 5 ? '…' : '')
      );
    }
    if (g.even_odd) parts.push('Even/odd: ' + String(g.even_odd));
    return parts.join(' · ');
  }

  function flattenEditionSearchRows(data) {
    const rows = [];
    const groups = data.groups || [];
    groups.forEach(function (g) {
      const eds = g.editions;
      if (!eds || !Array.isArray(eds)) return;
      const meta = formatEditionSearchMeta(g);
      eds.forEach(function (e) {
        if (!e || !e.file_url) return;
        rows.push({
          groupTitle: g.display_title || '',
          editorName: e.editor_name || 'Unknown editor',
          voicing: e.voicing != null ? String(e.voicing) : '',
          fileUrl: e.file_url,
          metaLine: meta,
        });
      });
    });
    return rows;
  }

  function mmToPx(mm) {
    return (mm * 96) / 25.4;
  }

  function getBookletMarginLeftMm() {
    return getSetting('marginLeftMm', DEFAULT_BOOKLET_MARGIN_MM);
  }
  function getBookletMarginRightMm() {
    return getSetting('marginRightMm', DEFAULT_BOOKLET_MARGIN_MM);
  }
  function getBookletMarginTopMm() {
    return getSetting('marginTopMm', DEFAULT_BOOKLET_MARGIN_MM);
  }
  function getBookletMarginBottomMm() {
    return getSetting('marginBottomMm', DEFAULT_BOOKLET_MARGIN_MM);
  }

  function applyCssVars() {
    const root = document.documentElement;
    root.style.setProperty('--booklet-margin-left-mm', String(getBookletMarginLeftMm()));
    root.style.setProperty('--booklet-margin-right-mm', String(getBookletMarginRightMm()));
    root.style.setProperty('--booklet-margin-top-mm', String(getBookletMarginTopMm()));
    root.style.setProperty('--booklet-margin-bottom-mm', String(getBookletMarginBottomMm()));
    root.style.setProperty('--booklet-font-scale', '1');
    const fk = state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT;
    loadGoogleFont(fk);
    root.style.setProperty('--booklet-body-font', fontStackFor(fk));
    root.style.setProperty(
      '--booklet-page-number-size-pt',
      String(getSetting('pageNumberSizePt', DEFAULT_PAGE_NUMBER_SIZE_PT))
    );
    const pnc = state.settings.pageNumberColor || '#000000';
    root.style.setProperty(
      '--booklet-page-number-color',
      /^#[0-9a-f]{6}$/i.test(pnc) ? pnc : '#000000'
    );
    const rc = state.settings.rubricColor || '#8b1538';
    root.style.setProperty('--booklet-rubric-color', /^#[0-9a-f]{6}$/i.test(rc) ? rc : '#8b1538');
    const lsc = state.settings.liturgicalSymbolColor || '#000000';
    root.style.setProperty(
      '--booklet-liturgical-symbol-color',
      /^#[0-9a-f]{6}$/i.test(lsc) ? lsc : '#000000'
    );
    var dco = Number(state.settings.dropCapOffsetEm);
    root.style.setProperty('--booklet-drop-cap-offset', (Number.isFinite(dco) ? dco : 0.05) + 'em');
    var listIndent = getSetting('listIndentEm', DEFAULT_LIST_INDENT_EM);
    listIndent = Math.min(4, Math.max(0, listIndent));
    root.style.setProperty('--booklet-list-indent', listIndent + 'em');
    // Zero indent puts the number on the text line. A hanging marker with no
    // padding is clipped by the page, so only a positive indent hangs.
    root.style.setProperty('--booklet-list-position', listIndent === 0 ? 'inside' : 'outside');
    root.style.setProperty('--booklet-list-item-pad', listIndent === 0 ? '0em' : '0.35em');
  }

  function getContentWidthPx() {
    const pageW = state.settings.pageSize === 'A5' ? 148 : 210;
    const ml = getBookletMarginLeftMm();
    const mr = getBookletMarginRightMm();
    return Math.max(200, mmToPx(pageW - ml - mr));
  }

  function getMaxPageBodyHeightPx() {
    const pageH = state.settings.pageSize === 'A5' ? 210 : 297;
    const mt = getBookletMarginTopMm();
    const mb = getBookletMarginBottomMm();
    return Math.max(120, mmToPx(pageH - mt - mb) - 2);
  }

  

  

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/"/g, '&quot;');
  }

  function normalizeHtmlColorForSanitize(v) {
    if (v == null) return '';
    const s = String(v).trim();
    if (!s) return '';
    // Bootstrap's near-black — the old colour-picker default. Map to true
    // black: printers halftone #212529, so it prints faint and fuzzy.
    if (/^#212529$/i.test(s) || /^rgb\(\s*33\s*,\s*37\s*,\s*41\s*\)$/i.test(s)) return '#000000';
    if (/^#[0-9a-f]{3,8}$/i.test(s)) return s;
    if (/^rgba?\s*\(/i.test(s)) return s;
    if (/^[a-z][a-z0-9()%,.\s-]*$/i.test(s) && s.length < 40) return s.toLowerCase();
    return '';
  }

  function sanitizeRichInlineStyle(styleStr) {
    const parts = [];
    const st = String(styleStr || '');
    const cm = st.match(/color\s*:\s*([^;]+)/i);
    if (cm) {
      const col = normalizeHtmlColorForSanitize(cm[1]);
      if (col) {
        parts.push('color:' + col);
      }
    }
    
    const ta = st.match(/text-align\s*:\s*([^;]+)/i);
    if (ta) {
      var v = ta[1].trim().toLowerCase();
      if (/^-webkit-/.test(v)) v = v.replace(/^-webkit-/, '');
      if (/^(left|center|right|justify|start|end)$/.test(v)) {
        parts.push('text-align:' + v);
      }
    }
    const tal = st.match(/text-align-last\s*:\s*([^;]+)/i);
    if (tal) {
      var vl = tal[1].trim().toLowerCase();
      if (/^(left|center|right|justify|start|end|auto)$/.test(vl)) {
        parts.push('text-align-last:' + vl);
      }
    }
    const fw = st.match(/font-weight\s*:\s*([^;]+)/i);
    if (fw) {
      var vw = fw[1].trim().toLowerCase();
      if (/^(normal|bold|[1-9]00)$/.test(vw)) {
        parts.push('font-weight:' + vw);
      }
    }
    const fs = st.match(/font-style\s*:\s*([^;]+)/i);
    if (fs) {
      var vs = fs[1].trim().toLowerCase();
      if (/^(normal|italic|oblique)$/.test(vs)) {
        parts.push('font-style:' + vs);
      }
    }
    const td = st.match(/text-decoration(?:-line)?\s*:\s*([^;]+)/i);
    if (td) {
      var vd = td[1].trim().toLowerCase();
      if (/^(none|underline|line-through|overline)$/.test(vd)) {
        parts.push('text-decoration:' + vd);
      }
    }
    const fv = st.match(/font-variant\s*:\s*([^;]+)/i);
    if (fv) {
      var vv = fv[1].trim().toLowerCase();
      if (/^(normal|small-caps)$/.test(vv)) {
        parts.push('font-variant:' + vv);
      }
    }
    return parts.join(';');
  }

  /**
   * Safe subset for rubric/reading/translation: b, i, u, br, lists, span[style=color].
   * @returns {DocumentFragment}
   */
  function sanitizeToFragment(html) {
    const frag = document.createDocumentFragment();
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html || '').trim();

    function appendChildren(parent, node) {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        const n = walk(c);
        if (!n) continue;
        if (n.nodeType === 11) {
          while (n.firstChild) parent.appendChild(n.firstChild);
        } else parent.appendChild(n);
      }
    }

    var liturgicalRe = /\\V\.|\\R\.|\\A\.|\\[+]|℣|℟|[†‡☩✝✞✟✠]/g;
    var liturgicalMap = {
      '\\V.': 'v', '\\R.': 'r', '\\A.': 'a', '\\+': '\u2720',
      '\u2123': 'v', '\u211F': 'r', '\u2720': '\u2720'
    };
    function expandLiturgical(text) {
      if (!liturgicalRe.test(text)) return document.createTextNode(text);
      liturgicalRe.lastIndex = 0;
      var frag = document.createDocumentFragment();
      var last = 0;
      var m;
      while ((m = liturgicalRe.exec(text)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var sp = document.createElement('span');
        sp.className = /^(?:\\V\.|\\R\.|\\A\.|\\[+]|℣|℟|✠)$/.test(m[0])
          ? 'versiculum'
          : 'liturgical-symbol';
        sp.textContent = liturgicalMap[m[0]] || m[0];
        frag.appendChild(sp);
        last = liturgicalRe.lastIndex;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      return frag;
    }

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return expandLiturgical(node.textContent);
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return null;
      const tag = node.tagName.toLowerCase();
      if (tag === 'br') return document.createElement('br');
      if (tag === 'b' || tag === 'strong') {
        const el = document.createElement('b');
        appendChildren(el, node);
        return el;
      }
      if (tag === 'i' || tag === 'em') {
        const el = document.createElement('i');
        appendChildren(el, node);
        return el;
      }
      if (tag === 'u') {
        const el = document.createElement('u');
        appendChildren(el, node);
        return el;
      }
      if (tag === 'ol' || tag === 'ul') {
        const el = document.createElement(tag);
        const start = node.getAttribute('start');
        if (tag === 'ol' && start != null && /^\d+$/.test(String(start).trim())) {
          const n0 = parseInt(start, 10);
          if (n0 >= 1 && n0 <= 9999) {
            el.setAttribute('start', String(n0));
          }
        }
        appendChildren(el, node);
        return el;
      }
      if (tag === 'li') {
        const el = document.createElement('li');
        appendChildren(el, node);
        return el;
      }
      if (tag === 'span') {
        var cls = (node.getAttribute('class') || '').trim();
        if (cls === 'versiculum') {
          const el = document.createElement('span');
          el.className = 'versiculum';
          appendChildren(el, node);
          return el;
        }
        const el = document.createElement('span');
        const safe = sanitizeRichInlineStyle(node.getAttribute('style') || '');
        if (safe) {
          el.setAttribute('style', safe);
        }
        appendChildren(el, node);
        return el;
      }
      if (tag === 'p' || tag === 'div') {
        const st = node.getAttribute('style') || '';
        var alignAttr = (node.getAttribute('align') || '').trim().toLowerCase();
        var safeStyle = sanitizeRichInlineStyle(st);
        if (!safeStyle && alignAttr && /^(left|center|right|justify)$/.test(alignAttr)) {
          safeStyle = 'text-align:' + alignAttr;
        }
        const el = document.createElement(tag);
        if (safeStyle) {
          el.setAttribute('style', safeStyle);
        }
        appendChildren(el, node);
        return el;
      }
      if (tag === 'font') {
        const col = normalizeHtmlColorForSanitize(node.getAttribute('color'));
        const inner = document.createDocumentFragment();
        appendChildren(inner, node);
        if (col) {
          const span = document.createElement('span');
          span.setAttribute('style', 'color:' + col);
          while (inner.firstChild) {
            span.appendChild(inner.firstChild);
          }
          return span;
        }
        return inner;
      }
      const f = document.createDocumentFragment();
      appendChildren(f, node);
      return f;
    }

    for (let c = tpl.content.firstChild; c; c = c.nextSibling) {
      const n = walk(c);
      if (!n) continue;
      if (n.nodeType === 11) {
        while (n.firstChild) frag.appendChild(n.firstChild);
      } else frag.appendChild(n);
    }
    return frag;
  }

  var versiculumReverseMap = { v: '\\V.', r: '\\R.', a: '\\A.', '+': '\\+', '\u2720': '\\+' };
  function initialRichHtmlForEditor(stored) {
    const s = stored || '';
    if (!s.trim()) return '<br>';
    if (!/<[a-z][\s\S]*>/i.test(s)) {
      return escapeHtml(s).replace(/\r\n|\r|\n/g, '<br>');
    }
    const w = document.createElement('div');
    w.appendChild(sanitizeToFragment(s));
    w.querySelectorAll('.versiculum').forEach(function(sp) {
      var text = (sp.textContent || '').trim();
      var code = versiculumReverseMap[text] || text;
      sp.replaceWith(document.createTextNode(code));
    });
    const h = w.innerHTML;
    return h.trim() ? h : '<br>';
  }

  function translationHasContent(html) {
    if (!html || typeof html !== 'string') return false;
    // Fast path: strip all tags and check for any non-whitespace text.
    if (!html.replace(/<[^>]*>/g, '').trim()) return false;
    // Full sanitize-then-check for edge cases (e.g. entities-only content).
    const w = document.createElement('div');
    w.appendChild(sanitizeToFragment(html));
    return (w.textContent || '').trim().length > 0;
  }

  function splitTranslationLines(text) {
    if (!text || !String(text).trim()) return [];
    return String(text).split('\n');
  }

  function renderSimpleMarkup(text) {
    return escapeHtml(text)
      .replace(/\*([^*]+)\*/g, '<strong>$1</strong>')
      .replace(/_([^_]+)_/g, '<em>$1</em>')
      .replace(/([†‡☩✝✞✟✠])/g, '<span class="liturgical-symbol">$1</span>')
      .replace(/\\V\./g, '<span class="versiculum">v</span>')
      .replace(/\\R\./g, '<span class="versiculum">r</span>')
      .replace(/\\A\./g, '<span class="versiculum">a</span>')
      .replace(/℣/g, '<span class="versiculum">v</span>')
      .replace(/℟/g, '<span class="versiculum">r</span>')
      .replace(/\\[+]/g, '<span class="versiculum">\u2720</span>')
      // "//" = manual line break within the same translation cell (a real
      // newline would instead pair the text with the NEXT chant system).
      .replace(/\s*\/\/\s*/g, '<br>')
      .replace(/\n+/g, '<br>');
  }

  function insertTextBoundaryMarkers(el) {
    el.querySelectorAll('br').forEach(function (br) {
      br.parentNode.insertBefore(document.createTextNode(' '), br);
    });
    el.querySelectorAll('div, p, li').forEach(function (blk) {
      blk.parentNode.insertBefore(document.createTextNode(' '), blk);
    });
  }

  function stripTagsForPreview(html) {
    const w = document.createElement('div');
    w.appendChild(sanitizeToFragment(html));
    insertTextBoundaryMarkers(w);
    let t = (w.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 48 ? t.slice(0, 48) + '…' : t;
  }

  function plainTextFromHtml(html) {
    const w = document.createElement('div');
    w.appendChild(sanitizeToFragment(html));
    insertTextBoundaryMarkers(w);
    return (w.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function stripGabcHeaderValue(v) {
    return String(v || '')
      .replace(/;+\s*$/g, '')
      .trim();
  }

  /** Section list line for chant blocks: office-part · name when both exist in GABC header. */
  function chantGabcListPreviewFromGabc(raw) {
    const s = String(raw || '').trim();
    if (!s) return 'Empty GABC';
    try {
      if (typeof getHeader === 'function') {
        const header = getHeader(s);
        const part = stripGabcHeaderValue(header['office-part'] || header.officePart);
        const name = stripGabcHeaderValue(header.name);
        if (part && name) return part + ' · ' + name;
      }
    } catch (e) {
      /* ignore */
    }
    const body = s.replace(/^[^\n%]*%%\s*\n?/m, '').trim() || s.split('\n')[0] || s;
    return body.replace(/\s+/g, ' ').trim();
  }

  function blockTypeMeta(b) {
    const t = b.type;
    if (t === 'rubric') {
      return { icon: 'bi-person-arms-up', color: '#8b1538', label: 'Rubric' };
    }
    if (t === 'reading') {
      return { icon: 'bi-text-paragraph', color: '#0d6efd', label: 'Text' };
    }
    if (t === 'chant_gabc') {
      return { icon: 'bi-music-note-beamed', color: '#6f42c1', label: 'Chant (GABC)' };
    }
    if (t === 'image') {
      return { icon: 'bi-image', color: '#198754', label: 'Image' };
    }
    if (t === 'title') {
      return { icon: 'bi-text-center', color: '#495057', label: 'Title rule' };
    }
    if (t === 'edition_pdf') {
      return { icon: 'bi-file-earmark-pdf', color: '#c41230', label: 'Edition PDF' };
    }
    if (t === 'page_break') {
      return { icon: '', color: '', label: 'Page break', noIcon: true, itemBg: '#e9ecef' };
    }
    if (t === 'blank_page') {
      return { icon: '', color: '', label: 'Blank page', noIcon: true, itemBg: '#f5f5f5' };
    }
    if (t === 'spacer') {
      return { icon: '', color: '', label: 'Spacer', noIcon: true, itemBg: '#f0f4f8' };
    }
    if (t === 'hr') {
      return { icon: '', color: '', label: 'Horizontal rule', noIcon: true, itemBg: '#f0f4f8' };
    }
    if (t === 'abc_notation') {
      return { icon: 'bi-music-note-list', color: '#0077aa', label: 'Music (ABC)' };
    }
    if (t === 'jgabc_propers') {
      return { icon: 'bi-music-note', color: '#fd7e14', label: 'Propers (legacy)' };
    }
    return { icon: 'bi-question-square', color: '#6c757d', label: t || 'Section' };
  }

  function blockListLinePreview(b) {
    if (b.type === 'rubric') {
      const st = String(b.sectionTitle || '').trim();
      const body = plainTextFromHtml(b.text || '');
      if (st && body) return st + ' · ' + body;
      return st || body || 'Empty rubric';
    }
    if (b.type === 'reading') {
      const st = String(b.sectionTitle || '').trim();
      const o = plainTextFromHtml(b.text || '');
      const tr = plainTextFromHtml(b.translation || '');
      const parts = [];
      if (st) parts.push(st);
      if (o) parts.push(o);
      if (translationHasContent(b.translation) && tr) parts.push('(' + tr + ')');
      return parts.length ? parts.join(' · ') : 'Empty text';
    }
    if (b.type === 'edition_pdf') {
      const tit = String(b.title || '').trim();
      const u = String(b.url || '').trim();
      const fr = b.pdfPageFrom != null ? b.pdfPageFrom : 1;
      const to = b.pdfPageTo;
      const pg =
        to != null && to !== '' && !isNaN(parseInt(to, 10))
          ? 'p.' + fr + '–' + to
          : 'p.' + fr + '+';
      if (tit && u) return tit + ' · ' + pg;
      if (tit) return tit + ' · ' + pg;
      if (u) return u + ' · ' + pg;
      return 'Edition PDF · set URL';
    }
    if (b.type === 'chant_gabc') {
      return chantGabcListPreviewFromGabc(b.gabc);
    }
    if (b.type === 'image') {
      const cap = String(b.label || '').trim();
      return cap || 'Image (no list label)';
    }
    if (b.type === 'title') {
      const tx = String(b.text || '').trim();
      return tx || 'Title (empty)';
    }
    if (b.type === 'page_break') {
      if (b.suppressPageNumber) {
        return b.excludeFromPageCount === false
          ? 'Page break · next page unnumbered'
          : 'Page break · next page unnumbered (not counted)';
      }
      return 'Page break';
    }
    if (b.type === 'blank_page') {
      return 'Blank page (unnumbered, not counted)';
    }
    if (b.type === 'spacer') {
      return 'Spacer (' + (b.heightMm || 10) + 'mm)';
    }
    if (b.type === 'hr') {
      return 'Horizontal rule';
    }
    if (b.type === 'abc_notation') {
      if (b.abcLabel && String(b.abcLabel).trim()) return String(b.abcLabel).trim();
      const firstLine = (b.abcText || '').split('\n').find(function (l) { return l.startsWith('T:'); });
      return firstLine ? firstLine.slice(2).trim() : 'ABC notation (no title)';
    }
    if (b.type === 'jgabc_propers') {
      return 'Legacy propers — replace with GABC';
    }
    return String(b.type || '');
  }

  function applyRichFontSize(ed, sizeCss, onChange) {
    ed.focus();
    try {
      document.execCommand('styleWithCSS', false, true);
    } catch (e) {
      /* ignore */
    }
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) {
      onChange();
      return;
    }
    const span = document.createElement('span');
    span.style.fontSize = sizeCss === 'inherit' ? 'inherit' : sizeCss;
    try {
      range.surroundContents(span);
    } catch (err) {
      const contents = range.extractContents();
      span.appendChild(contents);
      range.insertNode(span);
      range.setStartAfter(span);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    onChange();
  }

  function applyRichFontFamily(ed, familyKey, onChange) {
    ed.focus();
    try { document.execCommand('styleWithCSS', false, true); } catch (_) {}
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) { onChange(); return; }
    if (familyKey) loadGoogleFont(familyKey);
    const span = document.createElement('span');
    span.style.fontFamily = familyKey ? fontStackFor(familyKey) : 'inherit';
    try {
      range.surroundContents(span);
    } catch (err) {
      const contents = range.extractContents();
      span.appendChild(contents);
      range.insertNode(span);
      range.setStartAfter(span);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    onChange();
  }

  function toggleRichSmallCaps(ed, onChange) {
    ed.focus();
    try { document.execCommand('styleWithCSS', false, true); } catch (_) {}
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) { onChange(); return; }

    var ancestor = range.commonAncestorContainer;
    if (ancestor.nodeType === Node.TEXT_NODE) ancestor = ancestor.parentElement;
    var existing = ancestor && ancestor.closest && ancestor.closest('span[style*="font-variant"]');
    if (existing && existing !== ed && ed.contains(existing)) {
      existing.style.fontVariant = '';
      if (!existing.getAttribute('style')?.trim()) existing.removeAttribute('style');
    } else {
      const span = document.createElement('span');
      span.style.fontVariant = 'small-caps';
      try {
        range.surroundContents(span);
      } catch (err) {
        const contents = range.extractContents();
        span.appendChild(contents);
        range.insertNode(span);
        range.setStartAfter(span);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    onChange();
  }

  function getAncestorOl(ed) {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    var node = sel.getRangeAt(0).startContainer;
    while (node && node !== ed) {
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'OL') return node;
      node = node.parentNode;
    }
    return null;
  }

  function syncListStartInput(inp, ed) {
    var ol = getAncestorOl(ed);
    if (ol) {
      inp.value = ol.getAttribute('start') || '1';
      inp.disabled = false;
    } else {
      inp.value = '1';
      inp.disabled = true;
    }
  }

  function bindRichToolbar(toolbarRoot, ed, onChange) {
    let savedRange = null;

    var saveEdSelection = function () {
      var sel = window.getSelection();
      if (sel.rangeCount > 0 && ed.contains(sel.anchorNode) && ed.contains(sel.focusNode)) {
        try { savedRange = sel.getRangeAt(0).cloneRange(); } catch (_) {}
      }
    };
    ed.addEventListener('keyup', saveEdSelection);
    ed.addEventListener('mouseup', saveEdSelection);
    var selChangeHandler = function () {
      if (!document.contains(ed)) return;
      saveEdSelection();
    };
    document.addEventListener('selectionchange', selChangeHandler);
    // Expose cleanup so renderEditor can remove this listener before rebuilding the panel.
    toolbarRoot._richCleanup = function () {
      document.removeEventListener('selectionchange', selChangeHandler);
    };

    toolbarRoot.addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'SELECT' || e.target.tagName === 'OPTION' ||
          e.target.closest('select')) return;
      // Allow inputs (e.g. the list-start number field) to receive focus normally.
      if (e.target.tagName === 'INPUT' || e.target.closest('input')) return;
      e.preventDefault();
    }, false);

    function restoreSelection() {
      ed.focus();
      if (!savedRange) return;
      try {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(savedRange);
      } catch (eR) {
        /* ignore */
      }
    }

    toolbarRoot.querySelectorAll('[data-rich-cmd]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        restoreSelection();
        const cmd = btn.getAttribute('data-rich-cmd');
        try {
          try {
            document.execCommand('styleWithCSS', false, true);
          } catch (e1) {
            /* ignore */
          }
          if (cmd === 'justifyLeft' || cmd === 'justifyCenter' || cmd === 'justifyRight' || cmd === 'justifyFull') {
            document.execCommand(cmd, false, null);
            var alignVal = { justifyLeft: 'left', justifyCenter: 'center', justifyRight: 'right', justifyFull: 'justify' }[cmd];
            var children = ed.childNodes;
            for (var ci = 0; ci < children.length; ci++) {
              var ch = children[ci];
              if (ch.nodeType === 1 && (ch.tagName === 'DIV' || ch.tagName === 'P')) {
                ch.style.textAlign = alignVal;
                ch.removeAttribute('align');
              }
            }
            if (ed.style.textAlign) {
              ed.style.textAlign = '';
            }
            if (ed.getAttribute('align')) {
              ed.removeAttribute('align');
            }
            if (children.length === 0 || (children.length === 1 && children[0].nodeType === 3)) {
              var wrapper = document.createElement('div');
              wrapper.style.textAlign = alignVal;
              while (ed.firstChild) wrapper.appendChild(ed.firstChild);
              ed.appendChild(wrapper);
            }
          } else if (cmd === 'smallCaps') {
            toggleRichSmallCaps(ed, function () {});
          } else if (cmd) {
            document.execCommand(cmd, false, null);
          }
        } catch (err) {
          /* ignore */
        }
        onChange();
      });
    });
    const fontSel = toolbarRoot.querySelector('[data-rich-font-select]');
    if (fontSel) {
      fontSel.addEventListener('change', function () {
        const v = fontSel.value;
        if (v === '') return;
        restoreSelection();
        applyRichFontSize(ed, v, onChange);
        fontSel.value = '';
      });
    }
    const familySel = toolbarRoot.querySelector('[data-rich-family-select]');
    if (familySel) {
      familySel.addEventListener('change', function () {
        const v = familySel.value;
        if (v === '') return;
        restoreSelection();
        applyRichFontFamily(ed, v === 'inherit' ? '' : v, onChange);
        familySel.value = '';
      });
    }
    var colorPick = toolbarRoot.querySelector('.booklet-rich-color-pick');
    if (colorPick) {
      colorPick.addEventListener('input', function () {
        restoreSelection();
        try {
          document.execCommand('styleWithCSS', false, true);
          document.execCommand('foreColor', false, colorPick.value);
        } catch (e) { /* ignore */ }
        onChange();
      });
    }
    var listStartInp = toolbarRoot.querySelector('.booklet-rich-list-start');
    if (listStartInp) {
      var trackedOl = null;
      function updateListStart() {
        var ol = getAncestorOl(ed);
        trackedOl = ol;
        if (ol) {
          listStartInp.value = ol.getAttribute('start') || '1';
          listStartInp.disabled = false;
        } else {
          listStartInp.value = '1';
          listStartInp.disabled = true;
        }
      }
      ed.addEventListener('keyup', updateListStart);
      ed.addEventListener('mouseup', updateListStart);
      // Use the stored OL reference — by the time 'change' fires the editor
      // selection is gone because focus moved to this input.
      listStartInp.addEventListener('change', function () {
        var n = parseInt(listStartInp.value, 10);
        if (!Number.isFinite(n) || n < 1) return;
        if (!trackedOl) return;
        trackedOl.setAttribute('start', String(n));
        onChange();
      });
    }
    var richInsertShortcodeMap = { v: '\\V.', r: '\\R.', a: '\\A.', '+': '\\+' };
    toolbarRoot.querySelectorAll('[data-rich-insert]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        restoreSelection();
        var glyph = btn.getAttribute('data-rich-insert');
        var code = richInsertShortcodeMap[glyph] || glyph;
        try {
          document.execCommand('insertText', false, code);
        } catch (_) {}
        onChange();
      });
    });
    toolbarRoot.querySelectorAll('[data-rich-insert-text]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        restoreSelection();
        var txt = btn.getAttribute('data-rich-insert-text');
        try {
          document.execCommand('insertText', false, txt);
        } catch (_) {}
        onChange();
      });
    });
    toolbarRoot.querySelectorAll('[data-toggle-special]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tgt = document.getElementById(btn.getAttribute('data-toggle-special'));
        if (!tgt) return;
        var icon = btn.querySelector('i');
        if (tgt.classList.contains('d-none')) {
          tgt.classList.remove('d-none');
          tgt.classList.add('d-flex');
          if (icon) { icon.classList.remove('bi-chevron-right'); icon.classList.add('bi-chevron-down'); }
        } else {
          tgt.classList.add('d-none');
          tgt.classList.remove('d-flex');
          if (icon) { icon.classList.remove('bi-chevron-down'); icon.classList.add('bi-chevron-right'); }
        }
      });
    });
    ed.addEventListener('input', onChange);
    ed.addEventListener('blur', onChange);
  }

  function makeBookletChantContext(chantBlock) {
    const b = chantBlock || {};
    var ctxt = new exsurge.ChantContext(exsurge.TextMeasuringStrategy.Canvas);
    ctxt.condenseLineAmount = 1;
    const glyphMult = Number(b.chantGlyphScale) || 1.4;
    ctxt.scaleDefs = false;
    ctxt.setGlyphScaling((1 / 16) * glyphMult);
    const lyricPx = Number(b.chantNeumeSize) || 23;
    const glyphRatio = glyphMult / 1.4;
    ctxt.setFont(fontStackFor(chantFontKeyFor(b)), (lyricPx / 0.9) * glyphRatio);
    const hSpacing = Number(b.chantHorizSpacing) || 1.0;
    ctxt.interSyllabicMultiplier = 2.5 * hSpacing;
    ctxt.minLyricWordSpacing *= hSpacing;
    const vSpacing = Number(b.chantVertSpacing) || 1.0;
    ctxt.spaceBetweenSystems = 1.5 * vSpacing;
    ctxt.minSpaceAboveStaff = 2 * vSpacing;
    ctxt.minSpaceBelowStaff = 1 * vSpacing;
    const dropCapScale = Number(b.chantDropCapScale) || 1;
    if (dropCapScale !== 1) {
      ctxt.textStyles.dropCap.size = Math.round(ctxt.textStyles.dropCap.size * dropCapScale);
      ctxt.textStyles.dropCap.padding = 1 * dropCapScale;
    }
    if (ctxt.dropCapTextSize !== undefined) {
      ctxt.dropCapTextSize = ctxt.textStyles.dropCap.size;
    }
    const annotSizeAdj = Number(b.chantAnnotationSizeAdj) || 0;
    if (annotSizeAdj !== 0) {
      ctxt.textStyles.annotation.size = Math.max(1, Math.round(ctxt.textStyles.annotation.size + annotSizeAdj));
    }
    if (b.chantLyricLanguage === 'english' && typeof exsurge.English === 'function') {
      ctxt.defaultLanguage = new exsurge.English();
    } else if (typeof exsurge.Latin === 'function') {
      ctxt.defaultLanguage = new exsurge.Latin();
    }
    ctxt.accidentalSpaceMultiplier = 1.5;
    ctxt.specialCharProperties['font-family'] = "'Versiculum'";
    ctxt.specialCharProperties['font-variant'] = 'normal';
    ctxt.specialCharProperties['font-weight'] = '400';
    const symbolColor = String(state.settings.liturgicalSymbolColor || '#000000');
    ctxt.specialCharProperties.fill =
      /^#[0-9a-f]{6}$/i.test(symbolColor) ? symbolColor : '#000000';
    var defaultSpecialCharText = ctxt.specialCharText;
    ctxt.specialCharText = function (char) {
      return defaultSpecialCharText(char).toLowerCase();
    };
    const chantRub = String(b.chantRubricColor || '').trim();
    ctxt.setRubricColor(
      chantRub && /^#[0-9a-f]{6}$/i.test(chantRub) ? chantRub : '#000000'
    );
    const sc = String(b.chantStaffColor || '').trim();
    if (sc && /^#[0-9a-f]{3,8}$/i.test(sc)) {
      ctxt.staffLineColor = sc;
    }
    return ctxt;
  }

  /** Gap (mm) between the section title/source row and the content below. Default ~matches mb-1. */
  function sectionTitleGapMmOf(b) {
    var v = Number(b && b.sectionTitleGapMm);
    if (!Number.isFinite(v)) v = 1;
    return Math.min(30, Math.max(0, v));
  }

  function appendSectionHeading(wrap, b) {
    if (b.type !== 'rubric' && b.type !== 'reading') return;
    const t = String(b.sectionTitle || '').trim();
    const sref = String(b.sectionSourceRef || '').trim();
    if (!t && !sref) return;
    var titlePt = (b.titleFontSizePt || 11) + 'pt';
    var srcPt = (b.sourceFontSizePt || 9) + 'pt';
    var gapMm = sectionTitleGapMmOf(b) + 'mm';
    var srcCol = /^#[0-9a-f]{6}$/i.test(String(b.sourceColor || '').trim())
      ? String(b.sourceColor).trim()
      : '#6c757d';
    if (!t && sref) {
      const solo = document.createElement('div');
      solo.className = 'booklet-section-heading-source';
      solo.style.marginBottom = gapMm;
      solo.style.textAlign = 'right';
      solo.style.fontSize = srcPt;
      solo.style.color = srcCol;
      solo.innerHTML = renderSimpleMarkup(sref);
      wrap.appendChild(solo);
      return;
    }
    const row = document.createElement('div');
    row.className =
      'booklet-section-heading d-flex justify-content-between align-items-baseline gap-2 flex-wrap';
    row.style.marginBottom = gapMm;
    const left = document.createElement('div');
    left.className = 'fw-bold booklet-section-heading-title';
    left.style.fontSize = titlePt;
    left.textContent = t;
    row.appendChild(left);
    if (sref) {
      const right = document.createElement('div');
      right.className = 'booklet-section-heading-source';
      right.style.textAlign = 'right';
      right.style.fontSize = srcPt;
      right.style.color = srcCol;
      right.innerHTML = renderSimpleMarkup(sref);
      row.appendChild(right);
    }
    wrap.appendChild(row);
  }

  function stripLegacyBookletSettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    delete settings.fontScale;
    delete settings.chantNeumeSize;
    delete settings.chantStaffColor;
    delete settings.chantLinePadTop;
    delete settings.chantLyricTight;
    delete settings.chantSystemGap;
    delete settings.chantDropCapScale;
  }

  function chantDefaultsFromLegacySettings(leg) {
    return {
      chantNeumeSize: leg.chantNeumeSize != null ? Number(leg.chantNeumeSize) : 19.2,
      chantStaffColor: leg.chantStaffColor != null ? String(leg.chantStaffColor) : '',
      chantLinePadTop: leg.chantLinePadTop != null ? Number(leg.chantLinePadTop) : 6,
      chantLyricTight: leg.chantLyricTight != null ? Number(leg.chantLyricTight) : 0.7,
      chantSystemGap: leg.chantSystemGap != null ? Number(leg.chantSystemGap) : 4,
      chantDropCapScale: leg.chantDropCapScale != null ? Number(leg.chantDropCapScale) : 1,
    };
  }

  function normalizeBlocksV8(blocks, legSettings, applyLegacySpacingAndChant, migrateChantGapToV8Ui) {
    const leg = legSettings || {};
    const legacyGap =
      applyLegacySpacingAndChant && leg.sectionGapMm != null
        ? Math.min(30, Math.max(0, Number(leg.sectionGapMm)))
        : null;
    const legacyFont =
      applyLegacySpacingAndChant && leg.fontScale != null
        ? Math.min(1.5, Math.max(0.75, Number(leg.fontScale)))
        : null;
    const chantD = applyLegacySpacingAndChant ? chantDefaultsFromLegacySettings(leg) : null;

    return (blocks || []).map(function (b) {
      if (b.type === 'edition_pdf') {
        const o = normalizeEditionPdfBlock(b);
        if (o.hidden === undefined) o.hidden = false;
        if (o.sectionGapAfterMm == null) {
          o.sectionGapAfterMm = legacyGap != null ? legacyGap : DEFAULT_SECTION_GAP_AFTER_MM;
        } else {
          o.sectionGapAfterMm = Math.min(40, Math.max(-40, Number(o.sectionGapAfterMm)));
        }
        return o;
      }
      if (b.type === 'page_break') {
        const o = { ...b };
        if (o.hidden === undefined) o.hidden = false;
        o.suppressPageNumber = !!o.suppressPageNumber;
        // When suppressing, default to excluding from the count (front matter).
        o.excludeFromPageCount = o.suppressPageNumber
          ? o.excludeFromPageCount !== false
          : !!o.excludeFromPageCount;
        return o;
      }
      if (b.type === 'blank_page') {
        const o = { ...b };
        if (o.hidden === undefined) o.hidden = false;
        return o;
      }
      if (b.type === 'spacer') {
        const o = { ...b };
        if (o.hidden === undefined) o.hidden = false;
        if (o.heightMm == null) o.heightMm = 10;
        return o;
      }
      if (b.type === 'hr') {
        const o = { ...b };
        if (o.hidden === undefined) o.hidden = false;
        return o;
      }
      if (b.type === 'abc_notation') {
        const o = { ...b };
        if (o.hidden === undefined) o.hidden = false;
        if (o.abcText == null) o.abcText = '';
        if (o.abcLabel == null) o.abcLabel = '';
        if (o.abcScale == null) o.abcScale = 0.7;
        if (o.abcStaffWidth == null) o.abcStaffWidth = 100;
        if (o.abcMinPadding == null) o.abcMinPadding = 0;
        if (o.abcTimeBased == null) o.abcTimeBased = false;
        if (o.abcAlign == null) o.abcAlign = 'left';
        if (o.abcSystemGapMm == null) o.abcSystemGapMm = 2;
        else o.abcSystemGapMm = Math.min(20, Math.max(-8, Number(o.abcSystemGapMm)));
        if (!o.abcTextFont || (o.abcTextFont !== 'body' && BOOKLET_FONT_STACKS[o.abcTextFont] == null)) {
          o.abcTextFont = 'body';
        }
        if (o.abcStaffColor == null) o.abcStaffColor = '';
        if (o.abcNoteColor == null) o.abcNoteColor = '';
        if (o.abcShowTitle == null) o.abcShowTitle = false;
        if (o.sectionTitle == null) o.sectionTitle = '';
        if (o.sectionSourceRef == null) o.sectionSourceRef = '';
        if (o.titleFontSizePt == null) o.titleFontSizePt = 11;
        if (o.sourceFontSizePt == null) o.sourceFontSizePt = 9;
        if (o.sourceColor == null) o.sourceColor = '';
        if (o.sectionTitleGapMm == null) o.sectionTitleGapMm = 1;
        else o.sectionTitleGapMm = Math.min(30, Math.max(0, Number(o.sectionTitleGapMm)));
        if (o.abcTranslation == null) o.abcTranslation = '';
        if (o.abcTranslationLeftPct == null) o.abcTranslationLeftPct = 60;
        if (o.abcTranslationGapMm == null) o.abcTranslationGapMm = 4;
        if (o.abcTranslationBorder == null) o.abcTranslationBorder = false;
        if (o.abcTranslationFontSizePt == null) o.abcTranslationFontSizePt = 11;
        if (o.abcTranslationVAlign == null) o.abcTranslationVAlign = 'middle';
        if (o.abcTranslationTextAlign == null) o.abcTranslationTextAlign = 'left';
        if (o.sectionGapAfterMm == null) o.sectionGapAfterMm = DEFAULT_SECTION_GAP_AFTER_MM;
        return o;
      }
      const o = { ...b };
      if (o.hidden === undefined) o.hidden = false;
      if (o.sectionGapAfterMm == null) {
        o.sectionGapAfterMm = legacyGap != null ? legacyGap : DEFAULT_SECTION_GAP_AFTER_MM;
      } else {
        o.sectionGapAfterMm = Math.min(40, Math.max(-40, Number(o.sectionGapAfterMm)));
      }
      if (o.type === 'rubric' || o.type === 'reading') {
        if (o.fontScale == null) {
          o.fontScale = legacyFont != null ? legacyFont : DEFAULT_BLOCK_FONT_SCALE;
        } else {
          o.fontScale = Math.min(1.5, Math.max(0.75, Number(o.fontScale)));
        }
        if (o.bodyFontSizePt == null) o.bodyFontSizePt = 11;
        if (o.lineHeightPt == null) o.lineHeightPt = 16;
        if (o.titleFontSizePt == null) o.titleFontSizePt = 11;
        if (o.sourceFontSizePt == null) o.sourceFontSizePt = 9;
        if (o.sourceColor == null) o.sourceColor = '';
        if (o.sectionTitleGapMm == null) o.sectionTitleGapMm = 1;
        else o.sectionTitleGapMm = Math.min(30, Math.max(0, Number(o.sectionTitleGapMm)));
      }
      if (o.type === 'reading') {
        if (o.translationFontSizePt == null) o.translationFontSizePt = 11;
        if (o.dropCapOriginal === undefined) o.dropCapOriginal = !!o.useDropCap;
        if (o.dropCapTranslation === undefined) o.dropCapTranslation = false;
        o.dropCapStyle = o.dropCapStyle === 'ornamental' ? 'ornamental' : 'plain';
        o.dropCapColor = /^#[0-9a-f]{6}$/i.test(String(o.dropCapColor || '').trim())
          ? String(o.dropCapColor).trim()
          : '';
        o.dropCapDecorationColor =
          /^#[0-9a-f]{6}$/i.test(String(o.dropCapDecorationColor || '').trim())
            ? String(o.dropCapDecorationColor).trim()
            : '';
        const normalizeOptionalCapNumber = function (value, min, max) {
          const number = Number(value);
          return value !== '' && value != null && Number.isFinite(number)
            ? Math.min(max, Math.max(min, number))
            : null;
        };
        o.dropCapSizeEm = normalizeOptionalCapNumber(o.dropCapSizeEm, 1, 8);
        o.dropCapMarginTopEm = normalizeOptionalCapNumber(o.dropCapMarginTopEm, -2, 2);
        o.dropCapMarginRightEm = normalizeOptionalCapNumber(o.dropCapMarginRightEm, -1, 3);
        o.dropCapMarginBottomEm = normalizeOptionalCapNumber(o.dropCapMarginBottomEm, -2, 2);
        o.dropCapMarginLeftEm = normalizeOptionalCapNumber(o.dropCapMarginLeftEm, -1, 3);
        delete o.useDropCap;
      }
      if (o.type === 'chant_gabc') {
        const cd = chantD || {};
        o.chantNeumeSize =
          o.chantNeumeSize != null
            ? (Number(o.chantNeumeSize) || 23)
            : (Number(cd.chantNeumeSize) || 23);
        o.chantGlyphScale =
          o.chantGlyphScale != null
            ? (Number(o.chantGlyphScale) || 1.4)
            : 1.4;
        o.chantStaffColor = o.chantStaffColor != null ? String(o.chantStaffColor) : cd.chantStaffColor || '';
        if (o.chantHorizSpacing == null) {
          if (o.chantLyricTight != null) {
            o.chantHorizSpacing = (Number(o.chantLyricTight) || 1.1) / 1.1;
          } else {
            o.chantHorizSpacing = 1.0;
          }
        } else {
          o.chantHorizSpacing = Number(o.chantHorizSpacing) || 1.0;
        }
        if (o.chantVertSpacing == null) {
          o.chantVertSpacing = 1.0;
        } else {
          o.chantVertSpacing = Number(o.chantVertSpacing) || 1.0;
        }
        if (o.chantLineGap == null) {
          o.chantLineGap = 1.0;
        } else {
          o.chantLineGap = Number(o.chantLineGap) || 1.0;
        }
        delete o.chantLyricTight;
        delete o.chantSystemGap;
        delete o.chantLinePadTop;
        o.chantDropCapScale =
          o.chantDropCapScale != null
            ? (Number(o.chantDropCapScale) || 1)
            : (Number(cd.chantDropCapScale) || 1);
        if (o.chantUseDropCap === undefined) o.chantUseDropCap = true;
        if (o.chantLyricLanguage !== 'english') o.chantLyricLanguage = 'latin';
        // `crimson` was the old hard-coded renderer marker, not a user-selected
        // override. Migrate it (and unknown values) to the booklet body font.
        if (!o.chantTextFont || o.chantTextFont === 'crimson' || o.chantTextFont === 'inherit') {
          o.chantTextFont = 'body';
        } else if (o.chantTextFont !== 'body' && BOOKLET_FONT_STACKS[o.chantTextFont] == null) {
          o.chantTextFont = 'body';
        }
        if (o.chantRubricColor === undefined) o.chantRubricColor = '';
        else {
          const cr = String(o.chantRubricColor).trim();
          o.chantRubricColor = /^#[0-9a-f]{6}$/i.test(cr) ? cr : '';
        }
        o.chantAnnotationSizeAdj =
          o.chantAnnotationSizeAdj != null ? (Number(o.chantAnnotationSizeAdj) || 0) : 0;
        o.chantAnnotationYAdj =
          o.chantAnnotationYAdj != null ? (Number(o.chantAnnotationYAdj) || 0) : 0;
        if (o.chantTranslation === undefined) o.chantTranslation = '';
        if (o.chantTranslationLeftPct == null) o.chantTranslationLeftPct = 60;
        if (o.chantTranslationGapMm == null) o.chantTranslationGapMm = 4;
        if (o.chantTranslationBorder === undefined) o.chantTranslationBorder = false;
        if (o.chantTranslationFontSizePt == null) o.chantTranslationFontSizePt = 11;
        if (!o.chantTranslationVAlign) o.chantTranslationVAlign = 'middle';
        if (!o.chantTranslationTextAlign) o.chantTranslationTextAlign = 'left';
      }
      if (o.type === 'reading') {
        if (o.translation === undefined) o.translation = '';
        if (o.parallelLeftPct == null) o.parallelLeftPct = 50;
        if (o.parallelBorder === undefined) o.parallelBorder = false;
        if (o.parallelGapMm == null) o.parallelGapMm = 4;
        if (o.sectionTitle === undefined) o.sectionTitle = '';
        if (o.sectionSourceRef === undefined) o.sectionSourceRef = '';
      }
      if (o.type === 'rubric') {
        if (o.sectionTitle === undefined) o.sectionTitle = '';
        if (o.sectionSourceRef === undefined) o.sectionSourceRef = '';
      }
      if (o.type === 'image') {
        if (o.label === undefined) o.label = '';
        if (o.imageWidthPx == null) {
          o.imageWidthPx = 0;
        } else {
          o.imageWidthPx = Math.min(4000, Math.max(0, Math.round(Number(o.imageWidthPx))));
        }
        if (o.imageAlign !== 'left' && o.imageAlign !== 'right') {
          o.imageAlign = 'center';
        }
      }
      if (o.type === 'title') {
        if (o.text === undefined) o.text = '';
        o.titleFontKey = o.titleFontKey
          ? (BOOKLET_FONT_STACKS[o.titleFontKey] != null ? o.titleFontKey : migrateFontKey(o.titleFontKey))
          : '';
        // #212529 was the old picker default ("black"); migrate it to true
        // #000 — printers halftone near-black RGB, which prints faint/fuzzy.
        let tc = String(o.titleTextColor || '#000000').trim();
        if (/^#212529$/i.test(tc)) tc = '#000000';
        o.titleTextColor = /^#[0-9a-f]{6}$/i.test(tc) ? tc : '#000000';
        const lc = String(o.titleLineColor || '#adb5bd').trim();
        o.titleLineColor = /^#[0-9a-f]{6}$/i.test(lc) ? lc : '#adb5bd';
        if (o.titleFontSizePt == null) o.titleFontSizePt = 11;
        if (o.titleBold === undefined) o.titleBold = false;
        if (o.titleItalic === undefined) o.titleItalic = false;
        if (o.titleSmallCaps === undefined) o.titleSmallCaps = true;
      }
      return o;
    });
  }

  function finalizeProjectV8(parsed, applyLegacySpacingAndChant) {
    const oldSv =
      parsed.schemaVersion != null && Number.isFinite(Number(parsed.schemaVersion))
        ? Number(parsed.schemaVersion)
        : 1;
    const migrateChantGap = oldSv < SCHEMA_VERSION;
    parsed.schemaVersion = SCHEMA_VERSION;
    parsed.projectTitle = parsed.projectTitle != null ? String(parsed.projectTitle) : '';
    parsed.settings = parsed.settings || {};
    stripLegacyBookletSettings(parsed.settings);
    if (parsed.settings.splitClipPx != null && parsed.settings.descClipPx == null) {
      parsed.settings.descClipPx = parsed.settings.splitClipPx;
      parsed.settings.ascClipPx = parsed.settings.splitClipPx;
      delete parsed.settings.splitClipPx;
    }
    parsed.settings.previewDisplay =
      parsed.settings.previewDisplay === 'booklet' ? 'booklet' : 'scroll';
    parsed.settings.fontFamilyKey = migrateFontKey(parsed.settings.fontFamilyKey);
    parsed.settings.pageNumberSizePt = parseBoundedNumber(
      parsed.settings.pageNumberSizePt,
      6,
      24,
      DEFAULT_PAGE_NUMBER_SIZE_PT
    );
    const rc = parsed.settings.rubricColor || '#8b1538';
    parsed.settings.rubricColor = /^#[0-9a-f]{6}$/i.test(rc) ? rc : '#8b1538';
    const lsc = parsed.settings.liturgicalSymbolColor || '#000000';
    parsed.settings.liturgicalSymbolColor =
      /^#[0-9a-f]{6}$/i.test(lsc) ? lsc : '#000000';
    parsed.settings.autoHyphenate = parsed.settings.autoHyphenate !== false;
    const pnc = parsed.settings.pageNumberColor || '#000000';
    parsed.settings.pageNumberColor = /^#[0-9a-f]{6}$/i.test(pnc) ? pnc : '#000000';
    parsed.settings.listIndentEm = parseBoundedNumber(
      parsed.settings.listIndentEm,
      0,
      4,
      DEFAULT_LIST_INDENT_EM
    );
    const mg = Number(parsed.settings.marginMm);
    parsed.settings.marginMm = Number.isFinite(mg)
      ? Math.min(40, Math.max(6, Math.round(mg)))
      : DEFAULT_BOOKLET_MARGIN_MM;
    parsed.blocks = normalizeBlocksV8(
      parsed.blocks,
      parsed.settings,
      applyLegacySpacingAndChant,
      migrateChantGap
    );
    return parsed;
  }

  function migrateProject(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    const v = parsed.schemaVersion || 1;
    if (v >= SCHEMA_VERSION) {
      return finalizeProjectV8(parsed, false);
    }
    const applyLegacy = true;
    if (v === 7) {
      return finalizeProjectV8(parsed, false);
    }
    if (v === 6) {
      return finalizeProjectV8(parsed, applyLegacy);
    }
    if (v === 5) {
      parsed.projectTitle = parsed.projectTitle != null ? String(parsed.projectTitle) : '';
      parsed.settings = parsed.settings || {};
      parsed.blocks = (parsed.blocks || []).map((b) => {
        if (b.type === 'reading') {
          return {
            ...b,
            translation: b.translation != null ? b.translation : '',
            parallelLeftPct: b.parallelLeftPct != null ? b.parallelLeftPct : 50,
            parallelBorder: !!b.parallelBorder,
            parallelGapMm: b.parallelGapMm != null ? b.parallelGapMm : 4,
            sectionTitle: b.sectionTitle != null ? b.sectionTitle : '',
            sectionSourceRef: b.sectionSourceRef != null ? b.sectionSourceRef : '',
          };
        }
        if (b.type === 'rubric') {
          return {
            ...b,
            sectionTitle: b.sectionTitle != null ? b.sectionTitle : '',
            sectionSourceRef: b.sectionSourceRef != null ? b.sectionSourceRef : '',
          };
        }
        if (b.type === 'edition_pdf') return normalizeEditionPdfBlock(b);
        return { ...b };
      });
      return finalizeProjectV8(parsed, applyLegacy);
    }
    if (v === 4) {
      parsed.projectTitle = parsed.projectTitle != null ? String(parsed.projectTitle) : '';
      parsed.settings = parsed.settings || {};
      parsed.blocks = (parsed.blocks || []).map((b) => {
        if (b.type === 'reading') {
          return {
            ...b,
            translation: b.translation != null ? b.translation : '',
            parallelLeftPct: b.parallelLeftPct != null ? b.parallelLeftPct : 50,
            parallelBorder: !!b.parallelBorder,
            parallelGapMm: b.parallelGapMm != null ? b.parallelGapMm : 4,
            sectionTitle: '',
            sectionSourceRef: '',
          };
        }
        if (b.type === 'rubric') {
          return { ...b, sectionTitle: '', sectionSourceRef: '' };
        }
        if (b.type === 'edition_pdf') return normalizeEditionPdfBlock(b);
        return { ...b };
      });
      return finalizeProjectV8(parsed, applyLegacy);
    }
    if (v === 3) {
      parsed.projectTitle = '';
      parsed.settings = parsed.settings || {};
      parsed.settings.fontFamilyKey = BOOKLET_DEFAULT_FONT;
      parsed.settings.rubricColor = '#8b1538';
      parsed.blocks = (parsed.blocks || []).map((b) => {
        if (b.type === 'reading') {
          return {
            ...b,
            translation: b.translation != null ? b.translation : '',
            parallelLeftPct: b.parallelLeftPct != null ? b.parallelLeftPct : 50,
            parallelBorder: !!b.parallelBorder,
            parallelGapMm: b.parallelGapMm != null ? b.parallelGapMm : 4,
            sectionTitle: '',
            sectionSourceRef: '',
          };
        }
        if (b.type === 'rubric') {
          return { ...b, sectionTitle: '', sectionSourceRef: '' };
        }
        if (b.type === 'edition_pdf') return normalizeEditionPdfBlock(b);
        return { ...b };
      });
      return finalizeProjectV8(parsed, applyLegacy);
    }
    if (v === 2) {
      parsed.projectTitle = '';
      parsed.settings = parsed.settings || {};
      parsed.settings.previewDisplay = 'scroll';
      parsed.settings.fontFamilyKey = BOOKLET_DEFAULT_FONT;
      parsed.settings.rubricColor = '#8b1538';
      parsed.blocks = (parsed.blocks || []).map((b) => {
        if (b.type === 'image' && b.label === undefined) {
          return { ...b, label: '', imageWidthPx: 0, imageAlign: 'center' };
        }
        if (b.type === 'reading') {
          return {
            ...b,
            translation: '',
            parallelLeftPct: 50,
            parallelBorder: false,
            parallelGapMm: 4,
            sectionTitle: '',
            sectionSourceRef: '',
          };
        }
        if (b.type === 'rubric') {
          return { ...b, sectionTitle: '', sectionSourceRef: '' };
        }
        if (b.type === 'edition_pdf') return normalizeEditionPdfBlock({ ...b, type: 'edition_pdf' });
        return { ...b };
      });
      return finalizeProjectV8(parsed, applyLegacy);
    }
    if (v === 1) {
      parsed.projectTitle = '';
      parsed.settings = parsed.settings || {};
      parsed.settings.sectionGapMm = parsed.settings.sectionGapMm ?? 8;
      parsed.settings.previewDisplay = 'scroll';
      parsed.settings.fontFamilyKey = BOOKLET_DEFAULT_FONT;
      parsed.settings.rubricColor = '#8b1538';
      parsed.blocks = (parsed.blocks || []).map((b) => {
        if (b.type === 'jgabc_propers') {
          return {
            id: b.id,
            type: 'chant_gabc',
            gabc: '',
            legacyHash: b.hash || '',
          };
        }
        if (b.type === 'edition_pdf') {
          return normalizeEditionPdfBlock({
            ...b,
            pdfPageFrom: b.pdfPageFrom != null ? b.pdfPageFrom : 1,
            pdfPageTo: b.pdfPageTo != null ? b.pdfPageTo : null,
            title: b.title != null ? b.title : '',
            url: b.url != null ? b.url : '',
            catalogueEditorName: '',
            catalogueGroupTitle: '',
            catalogueSourceUrl: null,
          });
        }
        if (b.type === 'image') {
          return { ...b, label: b.label != null ? b.label : '', imageWidthPx: 0, imageAlign: 'center' };
        }
        if (b.type === 'reading') {
          return {
            ...b,
            translation: '',
            parallelLeftPct: 50,
            parallelBorder: false,
            parallelGapMm: 4,
            sectionTitle: '',
            sectionSourceRef: '',
          };
        }
        if (b.type === 'rubric') {
          return { ...b, sectionTitle: '', sectionSourceRef: '' };
        }
        return { ...b };
      });
      return finalizeProjectV8(parsed, applyLegacy);
    }
    return null;
  }

  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch (e) {
        console.warn('Autosave failed', e);
      }
    }, 400);
  }

  function loadAutosave() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        const v7old = localStorage.getItem('liturgyBooklet_autosave_v7');
        if (v7old && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v7old));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v7');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const v6old = localStorage.getItem('liturgyBooklet_autosave_v6');
        if (v6old && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v6old));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v6');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const v5old = localStorage.getItem('liturgyBooklet_autosave_v5');
        if (v5old && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v5old));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v5');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const v4 = localStorage.getItem('liturgyBooklet_autosave_v4');
        if (v4 && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v4));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v4');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const v3 = localStorage.getItem('liturgyBooklet_autosave_v3');
        if (v3 && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v3));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v3');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const v2 = localStorage.getItem('liturgyBooklet_autosave_v2');
        if (v2 && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(v2));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v2');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        const old = localStorage.getItem('liturgyBooklet_autosave_v1');
        if (old && !localStorage.getItem(STORAGE_KEY)) {
          const m = migrateProject(JSON.parse(old));
          if (m) {
            state = m;
            applyCssVars();
            localStorage.removeItem('liturgyBooklet_autosave_v1');
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
        return;
      }
      const m = migrateProject(JSON.parse(raw));
      if (m && Array.isArray(m.blocks)) {
        state = m;
        applyCssVars();
      }
    } catch (e) {
      console.warn('Autosave load failed', e);
    }
  }

  function syncControlsFromState() {
    const sz = document.getElementById('selPageSize');
    const sf = document.getElementById('selBookletFont');
    const pt = document.getElementById('inpProjectTitle');
    if (sz) sz.value = state.settings.pageSize;
    if (sf) sf.value = state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT;
    if (pt) pt.value = state.projectTitle != null ? state.projectTitle : '';
    var syncNum = function (id, key, fallback) {
      var el = document.getElementById(id);
      if (el) el.value = String(getSetting(key, fallback));
    };
    syncNum('inpMarginTop', 'marginTopMm', DEFAULT_BOOKLET_MARGIN_MM);
    syncNum('inpMarginBottom', 'marginBottomMm', DEFAULT_BOOKLET_MARGIN_MM);
    syncNum('inpMarginLeft', 'marginLeftMm', DEFAULT_BOOKLET_MARGIN_MM);
    syncNum('inpMarginRight', 'marginRightMm', DEFAULT_BOOKLET_MARGIN_MM);
    syncNum('inpSectionGap', 'sectionGapMm', DEFAULT_SECTION_GAP_AFTER_MM);
    syncNum('inpListIndent', 'listIndentEm', DEFAULT_LIST_INDENT_EM);
    var pnCfg = getPageNumberConfig();
    var pnSel = document.getElementById('selPageNumbers');
    if (pnSel) pnSel.value = pnCfg.position;
    var pnStart = document.getElementById('inpPageNumberStart');
    if (pnStart) pnStart.value = String(pnCfg.start);
    var pnSkip = document.getElementById('chkPageNumberSkipFirst');
    if (pnSkip) pnSkip.checked = pnCfg.skipFirst;
    syncNum('inpPageNumberVMm', 'pageNumberVMm', DEFAULT_PAGE_NUMBER_V_MM);
    syncNum('inpPageNumberHMm', 'pageNumberHMm', DEFAULT_PAGE_NUMBER_H_MM);
    syncNum('inpPageNumberSizePt', 'pageNumberSizePt', DEFAULT_PAGE_NUMBER_SIZE_PT);
    var pnColor = document.getElementById('inpPageNumberColor');
    if (pnColor) pnColor.value = state.settings.pageNumberColor || '#000000';
    var symbolColor = document.getElementById('inpLiturgicalSymbolColor');
    if (symbolColor) symbolColor.value = state.settings.liturgicalSymbolColor || '#000000';
    var autoHyphenate = document.getElementById('chkAutoHyphenate');
    if (autoHyphenate) autoHyphenate.checked = state.settings.autoHyphenate !== false;
    syncNum('inpGapTolerance', 'gapTolerancePx', GAP_FLEX_PX);
    syncNum('inpMarginTolerance', 'marginTolerancePx', MARGIN_TOLERANCE_PX);
    syncNum('inpOrphanLines', 'minOrphanLines', 3);
    syncNum('inpDescClipPx', 'descClipPx', 3);
    syncNum('inpAscClipPx', 'ascClipPx', 3);
    syncNum('inpPdfClipSafetyPx', 'pdfClipSafetyPx', 2);
    syncNum('inpDropCapOffset', 'dropCapOffsetEm', 0.05);
    var pdGrp = document.getElementById('btnGroupPreviewDisplay');
    if (pdGrp) {
      var cur = state.settings.previewDisplay === 'booklet' ? 'booklet' : 'scroll';
      pdGrp.querySelectorAll('[data-view]').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-view') === cur);
      });
    }
  }

  function gabcToExsurge(gabc) {
    return gabc
      .replace(/(<b>[^<]+)<sp>'(?:oe|œ)<\/sp>/g, '$1œ</b>\u0301<b>')
      .replace(/<v>\\([VRAvra])bar<\/v>/g, '$1/.')
      .replace(/<sp>([VRAvra])\/<\/sp>\.?/g, '$1/.')
      .replace(/<b><\/b>/g, '')
      .replace(/<sp>'(?:ae|æ)<\/sp>/g, 'ǽ')
      .replace(/<sp>'(?:oe|œ)<\/sp>/g, 'œ́')
      .replace(/<v>\\greheightstar<\/v>/g, '*')
      .replace(/<\/?sc>/g, '%')
      .replace(/<\/?b>/g, '*')
      .replace(/<\/?i>/g, '_')
      .replace(/(\s)_([^\s*]+)_(\(\))?(\s)/g, '$1^_$2_^$3$4')
      .replace(/(\([cf][1-4]\)|\s)(\d+\.)(\s\S)/g, '$1^$2^$3');
  }

  function renderChantGabcToLines(gabcRaw, widthPx, chantBlock, fullWidthPx) {
    if (!gabcRaw || !String(gabcRaw).trim()) {
      const d = document.createElement('div');
      d.className = 'text-muted small booklet-section';
      d.textContent =
        'Paste GABC here (e.g. from Ben Bloomfield’s propers tool — link under Advanced in the toolbar).';
      return [d];
    }
    try {
      const gabc = gabcToExsurge(String(gabcRaw));
      const header = getHeader(gabcRaw);
      const cb = chantBlock || {};
      const ctxt = makeBookletChantContext(cb);
      const staffColor = header.staffLineColor || (header.cValues && header.cValues.staffLineColor);
      const overrideStaff = String(cb.chantStaffColor || '').trim();
      if (!overrideStaff && staffColor) ctxt.staffLineColor = staffColor;
      const mappings = exsurge.Gabc.createMappingsFromSource(ctxt, gabc);
      const headerAllowsInitial = header['initial-style'] !== '0' && header['initial-style'] !== 0;
      const blockAllowsDropCap = cb.chantUseDropCap !== false;
      const initialStyle = blockAllowsDropCap && headerAllowsInitial;
      const score = new exsurge.ChantScore(ctxt, mappings, initialStyle);
      if (initialStyle && header.annotation) {
        try {
          const annotationArray = header.annotationArray;
          if (annotationArray) {
            score.annotation = new exsurge.Annotations(
              ctxt,
              annotationArray[0],
              annotationArray[1]
            );
          } else if (header.annotation) {
            score.annotation = new exsurge.Annotations(ctxt, header.annotation);
          }
        } catch (annErr) {
          console.warn('Annotation layout skipped', annErr);
        }
      }
      score.mapExsurgeToGabc = function () {};
      score.performLayout(ctxt);
      score.layoutChantLines(ctxt, widthPx);
      const html = score.createSvgForEachLine(ctxt);
      const temp = document.createElement('div');
      temp.innerHTML = html;
      const lines = [];
      var annotYAdj = Number(cb.chantAnnotationYAdj) || 0;
      var vSpacingGapPx = ctxt.staffInterval * 0.5 * (Number(cb.chantLineGap != null ? cb.chantLineGap : 1.0));

      var hasTranslation = fullWidthPx && translationHasContent(cb.chantTranslation);
      var transLines = hasTranslation ? splitTranslationLines(cb.chantTranslation) : [];
      var ctLeftPct, ctRightPct, ctHalfGapMm, ctTransFontPt, ctShowBorder, ctTransVAlign, ctTransTextAlign;
      if (hasTranslation) {
        ctLeftPct = Math.min(80, Math.max(20, parseInt(cb.chantTranslationLeftPct, 10) || 60));
        ctRightPct = 100 - ctLeftPct;
        ctHalfGapMm = (Math.min(20, Math.max(0, parseInt(cb.chantTranslationGapMm, 10) || 4))) / 2;
        ctTransFontPt = cb.chantTranslationFontSizePt || 11;
        ctShowBorder = !!cb.chantTranslationBorder;
        ctTransVAlign = cb.chantTranslationVAlign || 'middle';
        ctTransTextAlign = cb.chantTranslationTextAlign || 'left';
      }

      var offscreen = document.createElement('div');
      offscreen.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden';
      document.body.appendChild(offscreen);

      var svgs = temp.querySelectorAll('svg');
      svgs.forEach(function (svg, svgIdx) {
        // Exsurge emits generic `svg.Exsurge .lyric` rules in every SVG.
        // Unscoped, the final chant's stylesheet wins throughout the document:
        // spacing is measured at each block's requested size/font, but every
        // visible lyric is painted using the final block's settings.
        var styleScopeClass = 'booklet-chant-svg-' + (++chantSvgStyleScope);
        svg.classList.add(styleScopeClass);
        svg.querySelectorAll('style').forEach(function (styleEl) {
          styleEl.textContent = styleEl.textContent.replace(
            /svg\.Exsurge/g,
            'svg.Exsurge.' + styleScopeClass
          );
        });
        svg.setAttribute('overflow', 'visible');
        svg.style.overflow = 'visible';
        svg.querySelectorAll('text.annotation').forEach(function (ann) {
          var cy = parseFloat(ann.getAttribute('y'));
          if (Number.isFinite(cy)) ann.setAttribute('y', (cy - 6 - annotYAdj) + '');
        });
        offscreen.appendChild(svg);
        var gEl = svg.querySelector('g.chantLine');
        if (gEl) {
          gEl.setAttribute('transform', 'translate(0,0)');
          try {
            var bbox = gEl.getBBox();
            var margin = 2;
            var vx = bbox.x - margin;
            var vy = bbox.y - margin;
            var vw = bbox.width + margin * 2;
            var vh = bbox.height + margin * 2;
            var lyricEls = svg.querySelectorAll('text.lyric');
            var dropCapEl = svg.querySelector('text.dropCap');
            if (dropCapEl && lyricEls.length) {
              var maxLyricY = -Infinity;
              lyricEls.forEach(function (ly) {
                var lyY = parseFloat(ly.getAttribute('y'));
                if (Number.isFinite(lyY) && lyY > maxLyricY) maxLyricY = lyY;
              });
              if (Number.isFinite(maxLyricY)) {
                var lyricFontSize = parseFloat(window.getComputedStyle(lyricEls[0]).fontSize) || 17;
                var trimmedBottom = maxLyricY + lyricFontSize * 0.35;
                if (trimmedBottom < bbox.y + bbox.height) {
                  vh = trimmedBottom - vy;
                }
              }
            }
            if (!lyricEls.length) {
              var lyricPad = ctxt.staffInterval * 3;
              vh = Math.max(vh, bbox.height + margin * 2 + lyricPad);
            }
            svg.setAttribute('viewBox', vx + ' ' + vy + ' ' + vw + ' ' + vh);
            svg.setAttribute('width', vw);
            svg.setAttribute('height', vh);
          } catch (e) { /* getBBox can fail if SVG is empty */ }
        }
        offscreen.removeChild(svg);
        const line = document.createElement('div');
        line.className = 'booklet-chant-line';
        line.style.overflow = 'visible';
        line.style.marginBottom = vSpacingGapPx + 'px';

        if (hasTranslation) {
          var transHtml = '';
          if (svgIdx < svgs.length - 1) {
            transHtml = transLines[svgIdx] || '';
          } else {
            transHtml = transLines.slice(svgIdx).join('\n');
          }
          var table = document.createElement('table');
          table.className = 'booklet-chant-parallel';
          var tr = document.createElement('tr');
          var tdL = document.createElement('td');
          tdL.style.width = ctLeftPct + '%';
          tdL.style.paddingRight = ctHalfGapMm + 'mm';
          if (ctShowBorder) tdL.style.borderRight = '1px solid #adb5bd';
          tdL.appendChild(svg);
          var tdR = document.createElement('td');
          tdR.style.width = ctRightPct + '%';
          tdR.style.paddingLeft = ctHalfGapMm + 'mm';
          tdR.style.verticalAlign = ctTransVAlign;
          var transDiv = document.createElement('div');
          transDiv.className = 'booklet-richtext chant-translation';
          transDiv.style.fontSize = ctTransFontPt + 'pt';
          transDiv.style.textAlign = ctTransTextAlign;
          transDiv.innerHTML = renderSimpleMarkup(transHtml);
          tdR.appendChild(transDiv);
          tr.appendChild(tdL);
          tr.appendChild(tdR);
          table.appendChild(tr);
          line.appendChild(table);
        } else {
          line.appendChild(svg);
        }
        lines.push(line);
      });
      document.body.removeChild(offscreen);
      if (!lines.length) {
        const fb = document.createElement('div');
        fb.className = 'text-danger small booklet-section';
        fb.textContent = 'Could not render this GABC.';
        return [fb];
      }
      return lines;
    } catch (err) {
      console.error(err);
      const e = document.createElement('div');
      e.className = 'text-danger small booklet-section';
      e.textContent = 'GABC error: ' + (err.message || String(err));
      return [e];
    }
  }

  function ensurePdfWorker() {
    if (typeof pdfjsLib !== 'undefined') {
      pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    }
  }

  async function renderEditionPageUnits(b, widthPx) {
    const from = Math.max(1, parseInt(b.pdfPageFrom, 10) || 1);
    let to = b.pdfPageTo;
    if (to === '' || to === undefined || to === null) to = null;
    else to = parseInt(to, 10);
    if (!b.url || !String(b.url).trim()) {
      const d = document.createElement('div');
      d.className = 'text-muted small booklet-section';
      d.textContent = 'Add a PDF URL. Optionally set “From page” / “To page” to import only some pages.';
      return [d];
    }
    try {
      if (typeof pdfjsLib === 'undefined') throw new Error('PDF.js not loaded');
      ensurePdfWorker();
      const absUrl = resolvePdfUrl(b.url);
      if (!absUrl) throw new Error('No PDF URL');
      const proxyUrl =
        '/api/booklet/pdf-proxy?url=' + encodeURIComponent(absUrl);
      const pdf = await pdfjsLib.getDocument({ url: proxyUrl, withCredentials: true }).promise;
      const last =
        to != null && !isNaN(to) ? Math.min(to, pdf.numPages) : pdf.numPages;
      const first = Math.min(from, pdf.numPages);
      if (first > pdf.numPages || first > last) throw new Error('Invalid page range');
      const out = [];
      const pageWidthMm = state.settings.pageSize === 'A5' ? 148 : 210;
      const pageHeightMm = state.settings.pageSize === 'A5' ? 210 : 297;
      const fullPageWidthPx = mmToPx(pageWidthMm);
      const fullPageHeightPx = mmToPx(pageHeightMm);
      var PDF_DPI_MULT = 1;
      for (let pNum = first; pNum <= last; pNum++) {
        const page = await pdf.getPage(pNum);
        const base = page.getViewport({ scale: 1 });
        const scale = (fullPageWidthPx * PDF_DPI_MULT) / base.width;
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        canvas.width = vp.width;
        canvas.height = vp.height;
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const img = document.createElement('img');
        img.src = canvas.toDataURL('image/png');
        img.alt = 'PDF page ' + pNum;
        img.style.width = fullPageWidthPx + 'px';
        img.style.height = 'auto';
        img.style.objectPosition = 'top center';
        const unit = document.createElement('div');
        unit.className = 'booklet-pdf-page-unit booklet-pdf-bleed';
        unit.style.height = fullPageHeightPx + 'px';
        unit.style.maxHeight = fullPageHeightPx + 'px';
        unit.style.overflow = 'hidden';
        unit.dataset.editionUrl = absUrl;
        unit.dataset.editionPage = String(pNum);
        unit.appendChild(img);
        out.push(unit);
      }
      return out;
    } catch (e) {
      console.error(e);
      const d = document.createElement('div');
      d.className = 'text-warning small booklet-section';
      d.innerHTML =
        'Could not load PDF via the site proxy (you must be signed in). For external URLs the server fetches the file for you. ' +
        '<em>' +
        escapeHtml(e.message || String(e)) +
        '</em>';
      return [d];
    }
  }

  function loadInlineGoogleFonts(root) {
    root.querySelectorAll('span[style*="font-family"]').forEach(function (el) {
      var m = el.style.fontFamily.match(/^['"]?([^'",]+)/);
      if (m && BOOKLET_FONT_STACKS[m[1].trim()] != null) loadGoogleFont(m[1].trim());
    });
  }

  /**
   * Wrap the first alphabetic grapheme in sanitized rich text so the
   * ornamental initial has stable square dimensions even inside nested
   * div/span markup. Text before the letter is left exactly where it was.
   */
  function wrapOrnamentalDropCap(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let textNode;
    while ((textNode = walker.nextNode())) {
      const text = textNode.nodeValue || '';
      let segments;
      if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        segments = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), function (s) {
          return { value: s.segment, index: s.index };
        });
      } else {
        let offset = 0;
        segments = Array.from(text, function (value) {
          const segment = { value: value, index: offset };
          offset += value.length;
          return segment;
        });
      }
      const hit = segments.find(function (segment) { return /\p{L}/u.test(segment.value); });
      if (!hit) continue;

      const cap = document.createElement('span');
      cap.className = 'booklet-ornamental-initial';
      cap.setAttribute('aria-label', hit.value);
      const decoration = document.createElement('span');
      decoration.className =
        'booklet-ornamental-initial-layer booklet-ornamental-initial-decoration';
      decoration.dataset.capLetter = hit.value;
      decoration.setAttribute('aria-hidden', 'true');
      const glyph = document.createElement('span');
      glyph.className = 'booklet-ornamental-initial-layer booklet-ornamental-initial-letter';
      glyph.textContent = hit.value;
      cap.appendChild(decoration);
      cap.appendChild(glyph);
      const frag = document.createDocumentFragment();
      const end = hit.index + hit.value.length;
      if (hit.index) frag.appendChild(document.createTextNode(text.slice(0, hit.index)));
      frag.appendChild(cap);
      if (end < text.length) frag.appendChild(document.createTextNode(text.slice(end)));
      textNode.parentNode.replaceChild(frag, textNode);
      return;
    }
  }

  function applyAutomaticHyphenation(root, language) {
    const lang = language === 'en' ? 'en' : 'la';
    // Do not set lang="la" on the rendered element: EB Garamond's OpenType
    // Latin localisation deliberately substitutes historical V-shaped glyphs
    // for U. Hypher receives the language explicitly, so no lang attribute is
    // needed for discretionary break insertion.
    root.dataset.hyphenLanguage = lang;
    if (state.settings.autoHyphenate === false) return;
    root.classList.add('booklet-auto-hyphenate');
    const hypher = window.Hypher && window.Hypher.languages
      ? window.Hypher.languages[lang]
      : null;
    if (!hypher || typeof hypher.hyphenateText !== 'function') return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        const parent = node.parentElement;
        if (
          !node.nodeValue ||
          !/\p{L}{6}/u.test(node.nodeValue) ||
          parent?.closest('.versiculum, .liturgical-symbol, .booklet-ornamental-initial')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    nodes.forEach(function (textNode) {
      textNode.nodeValue = hypher.hyphenateText(textNode.nodeValue, 6);
    });
  }

  function fillReadingRichText(el, html, useDropCap, block, language) {
    el.appendChild(sanitizeToFragment(html || ''));
    applyAutomaticHyphenation(el, language);
    if (!useDropCap) return;
    const b = block || {};
    const dropCapStyle = b.dropCapStyle;
    el.classList.add('booklet-drop-cap');
    const setCapNumber = function (property, value, min, max) {
      const number = Number(value);
      if (value !== '' && value != null && Number.isFinite(number)) {
        el.style.setProperty(property, Math.min(max, Math.max(min, number)) + 'em');
      }
    };
    if (/^#[0-9a-f]{6}$/i.test(String(b.dropCapColor || '').trim())) {
      el.style.setProperty('--booklet-reading-drop-cap-color', String(b.dropCapColor).trim());
    }
    if (/^#[0-9a-f]{6}$/i.test(String(b.dropCapDecorationColor || '').trim())) {
      el.style.setProperty(
        '--booklet-reading-drop-cap-decoration-color',
        String(b.dropCapDecorationColor).trim()
      );
    }
    setCapNumber('--booklet-reading-drop-cap-size', b.dropCapSizeEm, 1, 8);
    setCapNumber('--booklet-reading-drop-cap-margin-top', b.dropCapMarginTopEm, -2, 2);
    setCapNumber('--booklet-reading-drop-cap-margin-right', b.dropCapMarginRightEm, -1, 3);
    setCapNumber('--booklet-reading-drop-cap-margin-bottom', b.dropCapMarginBottomEm, -2, 2);
    setCapNumber('--booklet-reading-drop-cap-margin-left', b.dropCapMarginLeftEm, -1, 3);
    if (dropCapStyle === 'ornamental') {
      el.classList.add('booklet-drop-cap--ornamental');
      wrapOrnamentalDropCap(el);
    }
  }

  function buildStaticSectionEl(b) {
    const wrap = document.createElement('div');
    wrap.className = 'booklet-section';
    wrap.dataset.blockId = b.id;
    if (b.type === 'rubric') {
      appendSectionHeading(wrap, b);
      const p = document.createElement('div');
      p.className = 'rubric booklet-richtext';
      p.style.color = b.rubricColor || '#8b1538';
      p.style.fontSize = (b.bodyFontSizePt || 11) + 'pt';
      p.style.lineHeight = (b.lineHeightPt || 16) + 'pt';
      p.appendChild(sanitizeToFragment(b.text || ''));
      p.querySelectorAll('span[style]').forEach(function (s) {
        s.style.removeProperty('color');
        if (!s.getAttribute('style')?.trim()) s.removeAttribute('style');
      });
      wrap.appendChild(p);
    } else if (b.type === 'reading') {
      var _lhPt = (b.lineHeightPt || 16) + 'pt';
      if (translationHasContent(b.translation)) {
        appendSectionHeading(wrap, b);
        const leftPct = Math.min(80, Math.max(20, parseFloat(b.parallelLeftPct) || 50));
        const rightPct = 100 - leftPct;
        const gapMm = Math.min(20, Math.max(0, parseInt(b.parallelGapMm, 10) || 4));
        const halfGap = gapMm / 2;
        const table = document.createElement('table');
        table.className = 'booklet-reading-parallel';
        const tr = document.createElement('tr');
        const tdL = document.createElement('td');
        tdL.style.width = leftPct + '%';
        tdL.style.paddingLeft = '0';
        tdL.style.paddingRight = halfGap + 'mm';
        tdL.style.paddingTop = '0';
        tdL.style.paddingBottom = '0';
        const tdR = document.createElement('td');
        tdR.style.width = rightPct + '%';
        tdR.style.paddingLeft = halfGap + 'mm';
        tdR.style.paddingRight = '0';
        tdR.style.paddingTop = '0';
        tdR.style.paddingBottom = '0';
        if (b.parallelBorder) {
          tdL.style.borderRight = '1px solid #adb5bd';
        }
        const innerL = document.createElement('div');
        innerL.className = 'booklet-richtext reading';
        innerL.style.fontSize = (b.bodyFontSizePt || 11) + 'pt';
        innerL.style.lineHeight = _lhPt;
        fillReadingRichText(innerL, b.text, b.dropCapOriginal, b, 'la');
        const innerR = document.createElement('div');
        innerR.className = 'booklet-richtext reading';
        innerR.style.fontSize = (b.translationFontSizePt || 11) + 'pt';
        innerR.style.lineHeight = _lhPt;
        fillReadingRichText(innerR, b.translation, b.dropCapTranslation, b, 'en');
        tdL.appendChild(innerL);
        tdR.appendChild(innerR);
        tr.appendChild(tdL);
        tr.appendChild(tdR);
        table.appendChild(tr);
        wrap.appendChild(table);
      } else {
        appendSectionHeading(wrap, b);
        const p = document.createElement('div');
        p.className = 'reading booklet-richtext';
        p.style.fontSize = (b.bodyFontSizePt || 11) + 'pt';
        p.style.lineHeight = _lhPt;
        fillReadingRichText(p, b.text, b.dropCapOriginal, b, 'la');
        wrap.appendChild(p);
      }
    } else if (b.type === 'image') {
      const frame = document.createElement('div');
      frame.className = 'booklet-image-frame';
      const align = b.imageAlign === 'left' || b.imageAlign === 'right' ? b.imageAlign : 'center';
      frame.style.textAlign = align;
      if (b.dataBase64 && b.mime) {
        const img = document.createElement('img');
        img.className = 'user-img';
        img.src = 'data:' + b.mime + ';base64,' + b.dataBase64;
        img.alt = '';
        const wPx = Number(b.imageWidthPx);
        if (Number.isFinite(wPx) && wPx > 0) {
          img.style.width = Math.min(4000, Math.round(wPx)) + 'px';
          img.style.maxWidth = '100%';
        }
        img.style.height = 'auto';
        img.style.display = 'inline-block';
        img.style.verticalAlign = 'top';
        frame.appendChild(img);
        wrap.appendChild(frame);
      } else {
        const p = document.createElement('p');
        p.className = 'text-muted small';
        p.textContent = 'No image — use Replace image in the editor.';
        wrap.appendChild(p);
      }
    } else if (b.type === 'title') {
      const row = document.createElement('div');
      row.className = 'booklet-title-rule';
      const lineL = document.createElement('span');
      lineL.className = 'booklet-title-rule-line';
      lineL.setAttribute('aria-hidden', 'true');
      const lineR = document.createElement('span');
      lineR.className = 'booklet-title-rule-line';
      lineR.setAttribute('aria-hidden', 'true');
      const textEl = document.createElement('span');
      textEl.className = 'booklet-title-rule-text';
      textEl.textContent = String(b.text || '').trim();
      if (b.titleFontSizePt) textEl.style.fontSize = b.titleFontSizePt + 'pt';
      if (b.titleBold) textEl.style.fontWeight = 'bold';
      if (b.titleItalic) textEl.style.fontStyle = 'italic';
      if (b.titleSmallCaps !== false) textEl.style.fontVariant = 'small-caps';
      else textEl.style.fontVariant = 'normal';
      const fk = (b.titleFontKey && BOOKLET_FONT_STACKS[b.titleFontKey] != null)
          ? b.titleFontKey
          : (state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT);
      loadGoogleFont(fk);
      textEl.style.fontFamily = fontStackFor(fk);
      const tc = String(b.titleTextColor || '').trim();
      textEl.style.color = /^#[0-9a-f]{6}$/i.test(tc) ? tc : '#000000';
      const lc = String(b.titleLineColor || '').trim();
      const lineCol = /^#[0-9a-f]{6}$/i.test(lc) ? lc : '#adb5bd';
      lineL.style.backgroundColor = lineCol;
      lineR.style.backgroundColor = lineCol;
      row.appendChild(lineL);
      row.appendChild(textEl);
      row.appendChild(lineR);
      wrap.appendChild(row);
    } else if (b.type === 'jgabc_propers') {
      const p = document.createElement('div');
      p.className = 'small text-muted';
      p.innerHTML =
        'Legacy “embedded propers” block. Converted to <strong>Chant (paste GABC)</strong> — paste your GABC or reload an older project.';
      wrap.appendChild(p);
    } else {
      wrap.textContent = 'Unknown block: ' + b.type;
    }
    loadInlineGoogleFonts(wrap);
    return wrap;
  }

  function blockSectionGapAfterMm(b) {
    return getSetting('sectionGapMm', DEFAULT_SECTION_GAP_AFTER_MM);
  }

  /**
   * Expand the w: lines of an ABC source into a flat list of lyric slots,
   * mirroring abcjs's own expansion: one slot per syllable / hold (_) / skip (*).
   */
  function expandAbcLyricSlots(abcSource) {
    var slots = [];
    String(abcSource).split(/\r?\n/).forEach(function (line) {
      var m = line.match(/^w:\s?(.*)$/);
      if (!m) return;
      m[1].trim().split(/\s+/).filter(Boolean).forEach(function (tok) {
        if (tok === '*') { slots.push({ t: 'skip' }); return; }
        if (/^_+$/.test(tok)) {
          for (var u = 0; u < tok.length; u++) slots.push({ t: 'hold' });
          return;
        }
        var trail = (tok.match(/_+$/) || [''])[0].length;
        var core = trail ? tok.slice(0, -trail) : tok;
        // Split internal hyphens into separate syllables, hyphen kept on the left part.
        var parts = core.match(/[^-]*-|[^-]+$/g) || [core];
        parts.forEach(function (p, pi) {
          var isLast = pi === parts.length - 1;
          slots.push({ t: 'text', text: p, raw: isLast && trail ? p + tok.slice(-trail) : p });
        });
        for (var u2 = 0; u2 < trail; u2++) slots.push({ t: 'hold' });
      });
    });
    return slots;
  }

  /**
   * abcjs (through at least v6.6.3) does not draw lyric extender lines: a hold
   * (_) renders as a blank lyric slot and a trailing underscore is left in the
   * syllable text. This matches lyric <text> elements against the parsed w:
   * slots, strips stray underscores, and draws the extender lines ourselves.
   * Bails out silently on any mismatch (e.g. multi-verse lyrics) — in that
   * case the output is simply unchanged.
   */
  function addAbcLyricExtenders(svg, abcSource) {
    var els = Array.prototype.slice.call(svg.querySelectorAll('text.abcjs-lyric'));
    if (!els.length) return;
    var slots = expandAbcLyricSlots(abcSource);
    if (!slots.length) return;
    var n = Math.min(els.length, slots.length);

    // Verify the 1:1 mapping before touching anything.
    for (var i = 0; i < n; i++) {
      var txt = els[i].textContent;
      var s = slots[i];
      if (s.t === 'text') {
        if (txt !== s.raw && txt !== s.text) return;
      } else if (txt.trim() !== '') {
        return;
      }
    }

    // Strip literal trailing underscores left in syllable text.
    for (var j = 0; j < n; j++) {
      if (slots[j].t === 'text' && slots[j].raw !== slots[j].text && els[j].textContent === slots[j].raw) {
        els[j].textContent = slots[j].text;
      }
    }

    function lineClassOf(el) {
      var mm = String(el.getAttribute('class') || '').match(/(?:^|\s)abcjs-l(\d+)(?:\s|$)/);
      return mm ? mm[1] : null;
    }

    var k = 0;
    while (k < n) {
      if (slots[k].t !== 'hold') { k++; continue; }
      var a = k - 1;
      while (a >= 0 && slots[a].t !== 'text') a--;
      var run = [];
      while (k < n && slots[k].t === 'hold') { run.push(els[k]); k++; }
      if (a < 0) continue;
      var anchorEl = els[a];
      var anchorLc = lineClassOf(anchorEl);
      // Group consecutive holds by system so a melisma wrapping to the next
      // system gets its own segment there rather than a diagonal line.
      var groups = [];
      run.forEach(function (hEl) {
        var lc = lineClassOf(hEl);
        var g = groups[groups.length - 1];
        if (g && g.lc === lc) g.els.push(hEl);
        else groups.push({ lc: lc, els: [hEl] });
      });
      groups.forEach(function (g) {
        var lastH = g.els[g.els.length - 1];
        var endX = parseFloat(lastH.getAttribute('x')) + 4;
        var startX, y;
        if (g.lc === anchorLc) {
          var bb;
          try { bb = anchorEl.getBBox(); } catch (_) { return; }
          startX = bb.x + bb.width + 1.5;
          y = parseFloat(anchorEl.getAttribute('y'));
        } else {
          startX = parseFloat(g.els[0].getAttribute('x')) - 8;
          y = parseFloat(g.els[0].getAttribute('y'));
        }
        if (!Number.isFinite(startX) || !Number.isFinite(endX) || !Number.isFinite(y) || endX - startX < 2) return;
        var ln = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        ln.setAttribute('x1', startX);
        ln.setAttribute('x2', endX);
        ln.setAttribute('y1', y);
        ln.setAttribute('y2', y);
        ln.setAttribute('stroke', anchorEl.getAttribute('fill') || '#000');
        ln.setAttribute('stroke-width', '0.9');
        if (g.lc != null) ln.setAttribute('class', 'abcjs-lyric-extender abcjs-l' + g.lc);
        (anchorEl.parentNode || svg).appendChild(ln);
      });
    }
  }

  /**
   * Render ABC notation using abcjs and return an array of cropped SVG elements
   * (one per staff system), ready to be used as individual flow items.
   * Returns null if abcjs is unavailable or no music rendered.
   */
  function renderAbcSvgs(abcText, staffWidthPx, scale, opts) {
    if (typeof ABCJS === 'undefined') return null;
    opts = opts || {};
    var showTitle = !!opts.showTitle;
    // Strip T: header lines if title rendering is suppressed.
    var textToRender = showTitle ? abcText : abcText.replace(/^T:[^\r\n]*[\r\n]?/gm, '');
    try {
      var mount = document.createElement('div');
      mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;width:' + staffWidthPx + 'px;';
      document.body.appendChild(mount);
      // abcjs defaults all text to Times New Roman / Helvetica, which don't
      // exist on the Heroku dyno where the PDF is rendered — headless Chrome
      // substitutes a blocky fallback. Pin every text class to a self-hosted
      // booklet face (the block's choice, or the booklet body font).
      var ABC_FONT = opts.fontFamily && BOOKLET_FONT_STACKS[opts.fontFamily] != null
        ? opts.fontFamily
        : (state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT);
      loadGoogleFont(ABC_FONT);
      mount.style.fontFamily = fontStackFor(ABC_FONT);
      var abcOpts = {
        scale: scale || 0.7,
        staffwidth: staffWidthPx,
        // Fixed staffwidth gives SVGs concrete pixel dimensions (no responsive:resize).
        add_classes: true,
        selectionColor: 'none',
        print: true,
        paddingtop: 4,
        paddingbottom: 4,
        paddingright: 0,
        paddingleft: 0,
        // Justify EVERY line (incl. the last/only one) to fill the full staff width,
        // so a short tune spreads across 100% of its container instead of sitting
        // ragged on the left. stretchlast:1 makes the justify test always pass.
        format: {
          stretchlast: 1,
          titlefont: ABC_FONT + ' 20',
          subtitlefont: ABC_FONT + ' 16',
          composerfont: ABC_FONT + ' 14 italic',
          vocalfont: ABC_FONT + ' 13',
          wordsfont: ABC_FONT + ' 16',
          textfont: ABC_FONT + ' 16',
          partsfont: ABC_FONT + ' 15',
          infofont: ABC_FONT + ' 14 italic',
          tempofont: ABC_FONT + ' 15 bold',
          voicefont: ABC_FONT + ' 13 bold',
          repeatfont: ABC_FONT + ' 13',
          measurefont: ABC_FONT + ' 14 italic',
          annotationfont: ABC_FONT + ' 12',
          gchordfont: ABC_FONT + ' 12',
        },
      };
      if (opts.staffColor) abcOpts.staffColor = opts.staffColor;
      if (opts.noteColor) abcOpts.noteColor = opts.noteColor;
      // Horizontal note spacing controls.
      var minPad = Math.max(0, Math.min(40, Number(opts.minPadding) || 0));
      if (opts.timeBased) {
        // Space notes purely by duration (ignores lyric widths) for even, metronomic layout.
        abcOpts.timeBasedLayout = { minPadding: minPad || 6, align: 'center' };
      } else if (minPad > 0) {
        // Force a minimum gap so bars with short lyrics don't collapse together.
        abcOpts.minPadding = minPad;
      }
      ABCJS.renderAbc(mount, textToRender, abcOpts);
      // abcjs renders ONE svg per tune containing all staff systems. To let the
      // paginator flow systems across pages, slice it into horizontal bands
      // (one per system) found via the abcjs-l<N> line classes.
      var svg = mount.querySelector('svg');
      if (!svg) {
        document.body.removeChild(mount);
        return null;
      }
      // abcjs doesn't draw lyric extender lines (melisma underscores); add them.
      try { addAbcLyricExtenders(svg, textToRender); } catch (extErr) { console.warn('ABC extenders skipped', extErr); }
      var result = [];
      var pad = 3;
      var fullBB = null;
      try { fullBB = svg.getBBox(); } catch (_) { /* empty svg */ }
      if (!fullBB || fullBB.width <= 0 || fullBB.height <= 0) {
        document.body.removeChild(mount);
        return null;
      }

      // Collect per-system vertical extents from abcjs-l<N> classes.
      var lineBands = {};
      svg.querySelectorAll('[class]').forEach(function (el) {
        var m = String(el.getAttribute('class') || '').match(/(?:^|\s)abcjs-l(\d+)(?:\s|$)/);
        if (!m) return;
        var n = parseInt(m[1], 10);
        var bb;
        try { bb = el.getBBox(); } catch (_) { return; }
        if (!bb || (bb.width === 0 && bb.height === 0)) return;
        if (!lineBands[n]) lineBands[n] = { top: bb.y, bottom: bb.y + bb.height };
        else {
          lineBands[n].top = Math.min(lineBands[n].top, bb.y);
          lineBands[n].bottom = Math.max(lineBands[n].bottom, bb.y + bb.height);
        }
      });
      var lineNums = Object.keys(lineBands).map(Number).sort(function (a, z) { return a - z; });

      // Fold unclassed drawing (tune title, etc.) into the nearest system.
      // abcjs's own gap between systems is empty space with no elements, so it
      // stays out of these boxes and the system-gap slider is the only air.
      if (lineNums.length > 1) {
        svg.querySelectorAll('*').forEach(function (el) {
          if (el.closest && el.closest('defs')) return;
          var tag = el.localName || el.tagName;
          if (tag === 'defs' || tag === 'style' || tag === 'clipPath' || tag === 'title' || tag === 'desc') return;
          var cls = String(el.getAttribute('class') || '');
          if (/(?:^|\s)abcjs-l\d+(?:\s|$)/.test(cls)) return;
          var bb;
          try { bb = el.getBBox(); } catch (_) { return; }
          if (!bb || bb.width <= 0 || bb.height <= 0) return;
          if (bb.height > fullBB.height * 0.85 && bb.width > fullBB.width * 0.85) return;
          var mid = bb.y + bb.height / 2;
          var best = lineNums[0];
          var bestDist = Infinity;
          for (var bi2 = 0; bi2 < lineNums.length; bi2++) {
            var band = lineBands[lineNums[bi2]];
            var dist = Math.abs(mid - (band.top + band.bottom) / 2);
            if (dist < bestDist) { bestDist = dist; best = lineNums[bi2]; }
          }
          var target = lineBands[best];
          target.top = Math.min(target.top, bb.y);
          target.bottom = Math.max(target.bottom, bb.y + bb.height);
        });
      }

      var pxPerUnit = staffWidthPx / (fullBB.width + pad * 2);

      function makeBandSvg(bandTop, bandBottom) {
        var clone = svg.cloneNode(true);
        var vbY = bandTop;
        var vbH = bandBottom - bandTop;
        clone.setAttribute('viewBox', (fullBB.x - pad) + ' ' + vbY + ' ' + (fullBB.width + pad * 2) + ' ' + vbH);
        clone.setAttribute('width', staffWidthPx + 'px');
        clone.setAttribute('height', Math.max(1, Math.round(vbH * pxPerUnit)) + 'px');
        clone.removeAttribute('id');
        clone.style.display = 'block';
        clone.style.maxWidth = '100%';
        // Crop: content of other systems must NOT bleed outside the band.
        clone.style.overflow = 'hidden';
        return clone;
      }

      if (lineNums.length <= 1) {
        // Single system (or no line classes found): one cropped svg.
        result.push(makeBandSvg(fullBB.y - pad, fullBB.y + fullBB.height + pad));
      } else {
        // Crop each system to its own ink. abcjs refuses to place systems closer
        // than ~16mm (staffsep 61px); splitting that empty gap at the midpoint
        // baked it into every SVG, so the system-gap slider could not remove it.
        for (var ln = 0; ln < lineNums.length; ln++) {
          var cur = lineBands[lineNums[ln]];
          result.push(makeBandSvg(cur.top - pad, cur.bottom + pad));
        }
      }

      document.body.removeChild(mount);
      return result.length > 0 ? result : null;
    } catch (e) {
      console.error('ABC render error', e);
      return null;
    }
  }

  async function buildFlowList() {
    var w = getContentWidthPx();
    var out = [];
    for (var bi = 0; bi < state.blocks.length; bi++) {
      var b = state.blocks[bi];
      if (b.hidden) continue;
      if (b.type === 'page_break') {
        out.push({
          t: 'break',
          suppressPageNumber: !!b.suppressPageNumber,
          excludeFromPageCount: !!b.suppressPageNumber && b.excludeFromPageCount !== false,
        });
        continue;
      }
      if (b.type === 'blank_page') {
        out.push({ t: 'blank' });
        continue;
      }
      if (b.type === 'spacer') {
        var hMm = parseBoundedNumber(b.heightMm, -100, 100, 10);
        var hPx = mmToPx(hMm);
        var spacerEl = document.createElement('div');
        spacerEl.className = 'booklet-spacer';
        spacerEl.dataset.blockId = b.id;
        if (hPx < 0) {
          spacerEl.style.height = '0px';
          spacerEl.dataset.spacerMb = String(hPx);
        } else {
          spacerEl.style.height = hPx + 'px';
        }
        out.push({ t: 'flow', el: spacerEl, splittable: false, gapMm: 0, fixedHeightPx: hPx });
        continue;
      }
      if (b.type === 'hr') {
        var hrEl = document.createElement('div');
        hrEl.className = 'booklet-title-rule booklet-hr';
        hrEl.dataset.blockId = b.id;
        var hrLine = document.createElement('span');
        hrLine.className = 'booklet-title-rule-line';
        hrLine.setAttribute('aria-hidden', 'true');
        var hrLineColor = String(b.hrLineColor || '').trim();
        hrLine.style.backgroundColor = /^#[0-9a-f]{6}$/i.test(hrLineColor) ? hrLineColor : '#adb5bd';
        hrEl.appendChild(hrLine);
        out.push({ t: 'flow', el: hrEl, splittable: false, gapMm: blockSectionGapAfterMm(b) });
        continue;
      }
      var gapAfter = blockSectionGapAfterMm(b);
      var splittable = (b.type === 'rubric' || b.type === 'reading');
      if (b.type === 'chant_gabc') {
        var chantW = w;
        var chantFullW = null;
        if (translationHasContent(b.chantTranslation)) {
          var ctLPct = Math.min(80, Math.max(20, parseInt(b.chantTranslationLeftPct, 10) || 60));
          var ctGapPx = mmToPx(Math.min(20, Math.max(0, parseInt(b.chantTranslationGapMm, 10) || 4)));
          chantW = Math.round(w * ctLPct / 100 - ctGapPx / 2);
          chantFullW = w;
        }
        var chantSig = JSON.stringify([
          b.gabc, chantW, chantFullW,
          b.chantNeumeSize, b.chantGlyphScale, b.chantHorizSpacing,
          b.chantVertSpacing, b.chantLineGap,
          b.chantDropCapScale, b.chantUseDropCap, b.chantLyricLanguage,
          b.chantTextFont, b.chantStaffColor, b.chantRubricColor,
          state.settings.liturgicalSymbolColor,
          b.chantAnnotationSizeAdj, b.chantAnnotationYAdj,
          b.chantTranslation, b.chantTranslationLeftPct, b.chantTranslationGapMm,
          b.chantTranslationBorder, b.chantTranslationFontSizePt,
          b.chantTranslationVAlign, b.chantTranslationTextAlign
        ]);
        var cached = chantRenderCache.get(b.id);
        var lines;
        if (cached && cached.sig === chantSig) {
          // Cache hit — clone pristine nodes so the cache copy stays intact.
          lines = cached.lines.map(function (el) { return el.cloneNode(true); });
        } else {
          lines = renderChantGabcToLines(b.gabc || '', chantW, b, chantFullW);
          // Store pristine clones before they enter the page DOM.
          chantRenderCache.set(b.id, { sig: chantSig, lines: lines.map(function (el) { return el.cloneNode(true); }) });
        }
        var chantStaffInterval = 100 * (1 / 16) * (Number(b.chantGlyphScale) || 1.4);
        var chantVGapPx = chantStaffInterval * 0.5 * (Number(b.chantLineGap != null ? b.chantLineGap : 1.0));
        for (var li = 0; li < lines.length; li++) {
          lines[li].dataset.blockId = b.id;
          var isLast = li === lines.length - 1;
          var flowItem = { t: 'flow', el: lines[li], splittable: false, gapMm: isLast ? gapAfter : 0 };
          if (li > 0) flowItem.internalGapPx = chantVGapPx;
          flowItem.measureKey = b.id + '#c' + li;
          flowItem.measureSig = chantSig;
          out.push(flowItem);
        }
        continue;
      }
      if (b.type === 'abc_notation') {
        if (!b.abcText || !String(b.abcText).trim()) {
          var abcPh = document.createElement('div');
          abcPh.className = 'booklet-section text-muted small';
          abcPh.dataset.blockId = b.id;
          abcPh.textContent = 'Paste ABC notation in the editor.';
          out.push({ t: 'flow', el: abcPh, splittable: false, gapMm: gapAfter });
          continue;
        }

        // Translation column settings.
        var abcHasTrans = translationHasContent(b.abcTranslation);
        var abcLeftPct = Math.min(80, Math.max(20, parseInt(b.abcTranslationLeftPct, 10) || 60));
        var abcRightPct2 = 100 - abcLeftPct;
        var abcHalfGapMm = (Math.min(20, Math.max(0, parseInt(b.abcTranslationGapMm, 10) || 4))) / 2;
        var abcTransFontPt = b.abcTranslationFontSizePt || 11;
        var abcShowBorder = !!b.abcTranslationBorder;
        var abcTransVAlign = b.abcTranslationVAlign || 'middle';
        var abcTransTextAlign = b.abcTranslationTextAlign || 'left';
        var abcTransLines = abcHasTrans ? splitTranslationLines(b.abcTranslation) : [];

        var abcScale = Math.max(0.1, Math.min(3.0, Number(b.abcScale) || 0.7));
        var abcStaffWidthPct = Math.max(20, Math.min(100, Number(b.abcStaffWidth) || 100));
        var abcContentW = abcHasTrans
          ? Math.round(w * abcLeftPct / 100 - mmToPx(abcHalfGapMm))
          : w;
        var abcStaffW = Math.round(abcContentW * abcStaffWidthPct / 100);

        var abcShowTitle = !!b.abcShowTitle;
        var abcGapRaw = parseFloat(b.abcSystemGapMm);
        // 0 is a real value (flush). The old `|| 2` turned a gap of 0 back into 2mm.
        var abcSystemGapMm = Math.min(20, Math.max(-8, Number.isFinite(abcGapRaw) ? abcGapRaw : 2));
        var abcFont = abcFontKeyFor(b);
        var abcSColor = String(b.abcStaffColor || '').trim();
        var abcNColor = String(b.abcNoteColor || '').trim();
        var abcMinPad = Math.max(0, Math.min(40, Number(b.abcMinPadding) || 0));
        var abcTimeBased = !!b.abcTimeBased;

        // Cache is keyed on everything that affects rendering.
        var abcSig = JSON.stringify([
          b.abcText, abcScale, abcStaffW, abcShowTitle, abcSColor, abcNColor,
          abcMinPad, abcTimeBased, abcFont,
          b.abcTranslation, b.abcTranslationLeftPct, b.abcTranslationGapMm,
          b.abcTranslationBorder, b.abcTranslationFontSizePt,
          b.abcTranslationVAlign, b.abcTranslationTextAlign
        ]);
        var abcCached = abcRenderCache.get(b.id);
        var abcSvgs;
        if (abcCached && abcCached.sig === abcSig) {
          abcSvgs = abcCached.svgs.map(function (s) { return s.cloneNode(true); });
        } else {
          abcSvgs = renderAbcSvgs(b.abcText, abcStaffW, abcScale, {
            showTitle: abcShowTitle,
            staffColor: abcSColor || undefined,
            noteColor: abcNColor || undefined,
            minPadding: abcMinPad,
            timeBased: abcTimeBased,
            fontFamily: abcFont,
          }) || [];
          abcRenderCache.set(b.id, { sig: abcSig, svgs: abcSvgs.map(function (s) { return s.cloneNode(true); }) });
        }

        if (abcSvgs.length === 0) {
          var abcErrEl = document.createElement('div');
          abcErrEl.className = 'booklet-section text-warning small';
          abcErrEl.dataset.blockId = b.id;
          abcErrEl.textContent = 'ABC: no music rendered — check syntax.';
          out.push({ t: 'flow', el: abcErrEl, splittable: false, gapMm: gapAfter });
          continue;
        }

        // Each SVG becomes its own flow item (like GABC lines), so they can
        // distribute naturally across pages.
        var abcAlign = b.abcAlign === 'center' || b.abcAlign === 'right' ? b.abcAlign : 'left';
        var abcLineGapPx = mmToPx(abcSystemGapMm);
        for (var ai = 0; ai < abcSvgs.length; ai++) {
          var abcSvg = abcSvgs[ai];
          // SVGs are display:block with explicit width, so auto margins align them.
          if (abcAlign === 'center') {
            abcSvg.style.marginLeft = 'auto';
            abcSvg.style.marginRight = 'auto';
          } else if (abcAlign === 'right') {
            abcSvg.style.marginLeft = 'auto';
            abcSvg.style.marginRight = '0';
          }
          var abcLine = document.createElement('div');
          abcLine.className = 'booklet-chant-line booklet-abc-block';
          abcLine.style.overflow = 'visible';
          abcLine.dataset.blockId = b.id;
          // Add section heading (title / source ref) above the first system only.
          if (ai === 0) {
            var abcSt = String(b.sectionTitle || '').trim();
            var abcSrc = String(b.sectionSourceRef || '').trim();
            if (abcSt || abcSrc) {
              var headRow = document.createElement('div');
              headRow.className = 'booklet-section-heading d-flex justify-content-between align-items-baseline gap-2 flex-wrap';
              headRow.style.marginBottom = sectionTitleGapMmOf(b) + 'mm';
              if (abcSt) {
                var headL = document.createElement('div');
                headL.className = 'fw-bold booklet-section-heading-title';
                headL.style.fontSize = (b.titleFontSizePt || 11) + 'pt';
                headL.textContent = abcSt;
                headRow.appendChild(headL);
              }
              if (abcSrc) {
                var headR = document.createElement('div');
                headR.className = 'booklet-section-heading-source';
                headR.style.fontSize = (b.sourceFontSizePt || 9) + 'pt';
                headR.style.color = /^#[0-9a-f]{6}$/i.test(String(b.sourceColor || '').trim())
                  ? String(b.sourceColor).trim()
                  : '#6c757d';
                headR.innerHTML = renderSimpleMarkup(abcSrc);
                headRow.appendChild(headR);
              }
              abcLine.appendChild(headRow);
            }
          }

          if (abcHasTrans) {
            // Pair translation lines with staff systems (same logic as GABC).
            var abcTransHtml = ai < abcSvgs.length - 1
              ? (abcTransLines[ai] || '')
              : abcTransLines.slice(ai).join('\n');
            var abcTable = document.createElement('table');
            abcTable.className = 'booklet-chant-parallel';
            var abcTr = document.createElement('tr');
            var abcTdL = document.createElement('td');
            abcTdL.style.width = abcLeftPct + '%';
            abcTdL.style.paddingRight = abcHalfGapMm + 'mm';
            abcTdL.style.verticalAlign = 'top';
            if (abcShowBorder) abcTdL.style.borderRight = '1px solid #adb5bd';
            abcTdL.appendChild(abcSvg);
            var abcTdR = document.createElement('td');
            abcTdR.style.width = abcRightPct2 + '%';
            abcTdR.style.paddingLeft = abcHalfGapMm + 'mm';
            abcTdR.style.verticalAlign = abcTransVAlign;
            var abcTransDiv = document.createElement('div');
            abcTransDiv.className = 'booklet-richtext chant-translation';
            abcTransDiv.style.fontSize = abcTransFontPt + 'pt';
            abcTransDiv.style.textAlign = abcTransTextAlign;
            abcTransDiv.innerHTML = renderSimpleMarkup(abcTransHtml);
            abcTdR.appendChild(abcTransDiv);
            abcTr.appendChild(abcTdL);
            abcTr.appendChild(abcTdR);
            abcTable.appendChild(abcTr);
            abcLine.appendChild(abcTable);
          } else {
            abcLine.appendChild(abcSvg);
          }

          var abcIsLast = ai === abcSvgs.length - 1;
          var abcFlowItem = { t: 'flow', el: abcLine, splittable: false, gapMm: abcIsLast ? gapAfter : 0 };
          if (ai > 0) abcFlowItem.internalGapPx = abcLineGapPx;
          abcFlowItem.measureKey = b.id + '#a' + ai;
          abcFlowItem.measureSig = abcSig + '|' + JSON.stringify([b.sectionTitle, b.sectionSourceRef, b.titleFontSizePt, b.sourceFontSizePt, b.sectionTitleGapMm]);
          out.push(abcFlowItem);
        }
        continue;
      }
      if (b.type === 'edition_pdf') {
        // Edition pages are expensive (PDF fetch + canvas render); cache the
        // finished units (they contain only <img> with data URLs — cloneable).
        var edSig = JSON.stringify([b.url, b.pdfPageFrom, b.pdfPageTo, state.settings.pageSize, w]);
        var edCached = editionRenderCache.get(b.id);
        var units;
        if (edCached && edCached.sig === edSig) {
          units = edCached.els.map(function (u) { return u.cloneNode(true); });
        } else {
          units = await renderEditionPageUnits(b, w);
          editionRenderCache.set(b.id, { sig: edSig, els: units.map(function (u) { return u.cloneNode(true); }) });
        }
        for (var ui = 0; ui < units.length; ui++) {
          units[ui].dataset.blockId = b.id;
          var edItem = { t: 'flow', el: units[ui], splittable: false, gapMm: ui === units.length - 1 ? gapAfter : 0, forceBreakBefore: true };
          // Full-page units carry an explicit pixel height — no measuring needed.
          var edH = parseFloat(units[ui].style && units[ui].style.height);
          if (Number.isFinite(edH) && edH > 0) edItem.fixedHeightPx = edH;
          out.push(edItem);
        }
        continue;
      }
      var el = buildStaticSectionEl(b);
      el.dataset.blockId = b.id;
      // Carry a cache key so paginateFlow can skip measureInContext on unchanged blocks.
      var staticSig = JSON.stringify([
        b.type, b.text, b.translation, b.sectionTitle, b.sectionSourceRef,
        b.sectionTitleGapMm,
        b.bodyFontSizePt, b.translationFontSizePt, b.lineHeightPt, b.titleFontSizePt,
        b.sourceFontSizePt, b.rubricColor, b.parallelLeftPct, b.parallelGapMm,
        b.parallelBorder, b.dropCapOriginal, b.dropCapTranslation, b.dropCapStyle,
        b.dropCapColor, b.dropCapDecorationColor, b.dropCapSizeEm, b.dropCapMarginTopEm,
        b.dropCapMarginRightEm, b.dropCapMarginBottomEm, b.dropCapMarginLeftEm, b.fontScale,
        b.titleFontKey, b.titleTextColor, b.titleLineColor, b.titleFontSizePt,
        b.titleBold, b.titleItalic, b.titleSmallCaps,
        b.imageWidthPx, b.imageAlign, b.dataBase64,
        b.hrLineColor, b.heightMm,
        state.settings.fontFamilyKey, state.settings.pageSize, state.settings.autoHyphenate
      ]);
      out.push({ t: 'flow', el: el, splittable: splittable, gapMm: gapAfter, measureKey: b.id + '#s', measureSig: staticSig });
    }
    // Prune cache entries for blocks that no longer exist.
    var liveIds = new Set(state.blocks.map(function (b) { return b.id; }));
    chantRenderCache.forEach(function (_, id) { if (!liveIds.has(id)) chantRenderCache.delete(id); });
    abcRenderCache.forEach(function (_, id) { if (!liveIds.has(id)) abcRenderCache.delete(id); });
    editionRenderCache.forEach(function (_, id) { if (!liveIds.has(id)) editionRenderCache.delete(id); });
    flowHeightCache.forEach(function (_, key) {
      var ownerId = String(key).split('#')[0];
      if (!liveIds.has(ownerId)) flowHeightCache.delete(key);
    });
    return out;
  }

  function ensureMeasurePageContext(mount, widthPx) {
    var ctx = mount._pageCtx;
    if (!ctx) {
      var page = document.createElement('div');
      page.className = 'booklet-page';
      page.dataset.size = state.settings.pageSize || 'A4';
      page.style.cssText = 'position:static;width:auto;height:auto;min-height:0;max-height:none;margin:0;padding:0;box-shadow:none;overflow:visible;';
      var inner = document.createElement('div');
      inner.className = 'page-inner-flow';
      var body = document.createElement('div');
      body.className = 'booklet-page-body';
      inner.appendChild(body);
      page.appendChild(inner);
      ctx = { page: page, body: body };
      mount._pageCtx = ctx;
    }
    ctx.page.dataset.size = state.settings.pageSize || 'A4';
    ctx.body.style.width = widthPx + 'px';
    return ctx;
  }

  function measureInContext(el, widthPx) {
    var mount = document.getElementById('bookletMeasureMount');
    if (!mount) {
      var c = el.cloneNode(true);
      c.style.cssText = 'visibility:hidden;position:absolute;width:' + widthPx + 'px;';
      document.body.appendChild(c);
      var h = c.getBoundingClientRect().height;
      c.remove();
      return h || 1;
    }
    mount.innerHTML = '';
    mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;overflow:visible;';
    var ctx = ensureMeasurePageContext(mount, widthPx);
    ctx.body.innerHTML = '';
    var clone = el.cloneNode(true);
    ctx.body.appendChild(clone);
    mount.appendChild(ctx.page);
    var h = clone.getBoundingClientRect().height;
    mount.removeChild(ctx.page);
    ctx.body.innerHTML = '';
    mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;width:1px;height:1px;overflow:hidden;';
    return h || 1;
  }

  function snapToLineHeight(targetPx, el) {
    var lineH = 23.2;
    if (el && el.style && el.style.fontSize) {
      var fs = parseFloat(el.style.fontSize);
      if (fs && Number.isFinite(fs) && fs >= 6) lineH = fs * 1.45;
    }
    var snapped = Math.floor(targetPx / lineH) * lineH;
    return snapped > 0 ? snapped : targetPx;
  }

  /**
   * Measure the REAL rendered line boxes of a splittable block and derive safe
   * cut heights (px from the block's top) that fall between lines. The
   * arithmetic snap (header + n * lineHeight) silently drifts off the true
   * line grid whenever a block contains a title, paragraph margins, drop caps
   * or fractional pt->px line heights — and a drifted cut slices through a
   * line of text, which the clip covers then only just about hide (and the
   * server's slightly different text metrics expose). Cutting at measured
   * boundaries removes that whole failure class.
   *
   * Returns { lines: [{top,bottom,rich}], cuts: [y,...] } (both ascending) or
   * null when nothing is measurable — callers fall back to the arithmetic snap.
   */
  function measureLineCutPoints(el, widthPx) {
    var mount = document.getElementById('bookletMeasureMount');
    if (!mount) return null;
    mount.innerHTML = '';
    mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;overflow:visible;';
    var ctx = ensureMeasurePageContext(mount, widthPx);
    ctx.body.innerHTML = '';
    var clone = el.cloneNode(true);
    ctx.body.appendChild(clone);
    mount.appendChild(ctx.page);

    var rects = [];
    try {
      var cloneTop = clone.getBoundingClientRect().top;
      function pushRect(r, rich) {
        if (r.height > 1 && r.width > 0.5) {
          rects.push({ top: r.top - cloneTop, bottom: r.bottom - cloneTop, rich: rich });
        }
      }
      var walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      var n;
      while ((n = walker.nextNode())) {
        if (!n.textContent || !n.textContent.trim()) continue;
        var rich = !!(n.parentElement && n.parentElement.closest('.booklet-richtext'));
        var range = document.createRange();
        range.selectNodeContents(n);
        var rs = range.getClientRects();
        for (var i = 0; i < rs.length; i++) pushRect(rs[i], rich);
      }
      // Graphics must never be sliced either: treat each as one opaque "line".
      clone.querySelectorAll('img, svg, canvas, hr').forEach(function (g) {
        pushRect(g.getBoundingClientRect(), false);
      });
    } catch (e) {
      rects = [];
    }

    mount.removeChild(ctx.page);
    ctx.body.innerHTML = '';
    mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;width:1px;height:1px;overflow:hidden;';

    if (!rects.length) return null;
    rects.sort(function (a, b) { return a.top - b.top; });
    // Merge vertically-overlapping rects into lines. Parallel columns share
    // line boxes; a drop cap spanning several lines merges them into one
    // uncuttable band.
    var lines = [];
    for (var j = 0; j < rects.length; j++) {
      var r = rects[j];
      var last = lines[lines.length - 1];
      if (last && r.top < last.bottom - 0.25) {
        if (r.bottom > last.bottom) last.bottom = r.bottom;
        if (r.top < last.top) last.top = r.top;
        last.rich = last.rich || r.rich;
      } else {
        lines.push({ top: r.top, bottom: r.bottom, rich: r.rich });
      }
    }
    if (lines.length < 2) return null;
    var cuts = [];
    for (var k = 1; k < lines.length; k++) {
      cuts.push((lines[k - 1].bottom + lines[k].top) / 2);
    }
    return { lines: lines, cuts: cuts };
  }

  function cutInfoHasRich(cutInfo) {
    if (!cutInfo) return false;
    for (var i = 0; i < cutInfo.lines.length; i++) if (cutInfo.lines[i].rich) return true;
    return false;
  }

  /** Count measured lines fully inside [fromY, toY]; body-text lines only when richOnly. */
  function countMeasuredLines(lines, fromY, toY, richOnly) {
    var c = 0;
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (L.top >= fromY - 0.5 && L.bottom <= toY + 0.5 && (!richOnly || L.rich)) c++;
    }
    return c;
  }

  function createClippedView(el, fromPx, toPx, widthPx, clipClass, lineHPx) {
    var isTop = clipClass === 'booklet-clip-top';
    var isMid = clipClass === 'booklet-clip-mid';
    var isBot = clipClass === 'booklet-clip-bottom';
    var descClip = getSetting('descClipPx', 3);
    var ascClip = getSetting('ascClipPx', 3);
    var extraBot = (isMid || isBot) ? descClip : 0;
    var container = document.createElement('div');
    container.className = 'booklet-clip-container' + (clipClass ? ' ' + clipClass : '');
    container.style.width = '100%';
    container.style.height = (toPx - fromPx + extraBot) + 'px';
    container.style.overflow = 'hidden';
    container.style.position = 'relative';
    container.setAttribute('aria-hidden', 'true');
    var clone = el.cloneNode(true);
    clone.style.position = 'relative';
    clone.style.top = (-fromPx) + 'px';
    clone.style.width = '100%';
    clone.style.pointerEvents = 'none';
    if (el.dataset && el.dataset.blockId) container.dataset.blockId = el.dataset.blockId;
    container.appendChild(clone);
    if ((isMid || isBot) && descClip > 0) {
      var coverTop = document.createElement('div');
      coverTop.className = 'booklet-clip-cover-top';
      coverTop.style.cssText = 'position:absolute;top:0;left:0;right:0;--cov-h:' + descClip + 'px;height:calc(var(--cov-h) + var(--booklet-pdf-clip-safety, 0px));background:#fff;z-index:1;';
      container.appendChild(coverTop);
    }
    if ((isTop || isMid) && ascClip > 0) {
      var coverBot = document.createElement('div');
      coverBot.className = 'booklet-clip-cover-bottom';
      coverBot.style.cssText = 'position:absolute;bottom:0;left:0;right:0;--cov-h:' + ascClip + 'px;height:calc(var(--cov-h) + var(--booklet-pdf-clip-safety, 0px));background:#fff;z-index:1;';
      container.appendChild(coverBot);
    }
    return container;
  }

  function getElementLineHeightPx(el) {
    var rt = el.querySelector('.booklet-richtext');
    if (rt && rt.style.lineHeight) {
      var val = parseFloat(rt.style.lineHeight);
      if (Number.isFinite(val) && val > 0) {
        if (rt.style.lineHeight.indexOf('pt') >= 0) return val * 96 / 72;
        return val;
      }
    }
    return LINE_H_PX;
  }

  function paginateFlow(flowItems, widthPx, pageHPx, lastPageReservePx) {
    var pages = [];
    var curEls = [];
    var curHeights = [];
    var curGaps = [];
    var curGapFlex = [];
    var gapFlexPx = getSetting('gapTolerancePx', GAP_FLEX_PX);
    var marginTolPx = getSetting('marginTolerancePx', MARGIN_TOLERANCE_PX);
    var defaultGapMm = getSetting('sectionGapMm', DEFAULT_SECTION_GAP_AFTER_MM);
    var pendingGapMm = defaultGapMm;
    var minOrphan = getSetting('minOrphanLines', 3);
    // Active after a page_break with suppress options; applies to every page
    // until the next page_break / blank_page (so multi-page front matter works).
    var activePageFlags = { suppressPageNumber: false, excludeFromPageCount: false };

    function numFlexGaps() {
      var n = 0;
      for (var j = 0; j < curGapFlex.length; j++) if (curGapFlex[j]) n++;
      return n;
    }

    function calcContent(delta) {
      var t = 0;
      for (var j = 0; j < curHeights.length; j++) {
        t += (curGapFlex[j] ? Math.max(0, curGaps[j] + delta) : curGaps[j]) + curHeights[j];
      }
      return t;
    }

    function buildAdjGaps(delta) {
      var out = [];
      for (var j = 0; j < curGaps.length; j++) {
        out.push(curGapFlex[j] ? Math.max(0, curGaps[j] + delta) : curGaps[j]);
      }
      return out;
    }

    function pushPage(els, gaps, padTop, padBot, blankOrOpts) {
      var opts = {};
      if (blankOrOpts === true) opts = { blank: true };
      else if (blankOrOpts && typeof blankOrOpts === 'object') opts = blankOrOpts;
      var blank = !!opts.blank;
      var suppress = blank || !!opts.suppressPageNumber || activePageFlags.suppressPageNumber;
      var exclude = blank || !!opts.excludeFromPageCount || activePageFlags.excludeFromPageCount;
      pages.push({
        elements: els,
        adjustedGaps: gaps,
        padTopAdjust: Math.round(padTop * 10) / 10,
        padBottomAdjust: Math.round(padBot * 10) / 10,
        blank: blank,
        suppressPageNumber: suppress,
        excludeFromPageCount: exclude,
      });
    }

    function finalizePage() {
      if (!curEls.length) return;
      var ideal = calcContent(0);
      var nf = numFlexGaps();
      var delta = 0;
      if (ideal > pageHPx) {
        delta = nf > 0 ? -Math.min(gapFlexPx, (ideal - pageHPx) / nf) : 0;
      } else if (ideal < pageHPx) {
        delta = nf > 0 ? Math.min(gapFlexPx, (pageHPx - ideal) / nf) : 0;
      }
      var adjusted = calcContent(delta);
      var padBot = Math.max(-marginTolPx, pageHPx - adjusted);
      pushPage(curEls, buildAdjGaps(delta), 0, padBot);
    }

    function flushPage() {
      finalizePage();
      curEls = [];
      curHeights = [];
      curGaps = [];
      curGapFlex = [];
      pendingGapMm = defaultGapMm;
    }

    function bestLineSnap(avail, maxAvail, headerOffset, footerOffset, lineHPx) {
      var lh = lineHPx || LINE_H_PX;
      var off = headerOffset || 0;
      var bot = footerOffset || 0;
      var textAvail = avail - off - bot;
      if (textAvail < lh) return { h: avail, borrow: 0 };
      var fn = Math.floor(textAvail / lh);
      var fh = off + fn * lh + bot;
      var ch = off + (fn + 1) * lh + bot;
      if (ch <= maxAvail) return { h: ch, borrow: Math.max(0, ch - avail) };
      if (fh > off + bot) return { h: fh, borrow: 0 };
      return { h: avail, borrow: 0 };
    }

    function measureBlockOffsets(el, widthPx) {
      var mount = document.getElementById('bookletMeasureMount');
      if (!mount) return { header: 0, footer: 0 };
      mount.innerHTML = '';
      mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;overflow:visible;';
      var ctx = ensureMeasurePageContext(mount, widthPx);
      ctx.body.innerHTML = '';
      var clone = el.cloneNode(true);
      ctx.body.appendChild(clone);
      mount.appendChild(ctx.page);
      var richtext = clone.querySelector('.booklet-richtext');
      var header = 0;
      var footer = 0;
      if (richtext) {
        var richRect = richtext.getBoundingClientRect();
        var cloneRect = clone.getBoundingClientRect();
        header = richRect.top - cloneRect.top;
        var cloneH = cloneRect.height;
        var rtBottom = header + richRect.height;
        footer = Math.max(0, cloneH - rtBottom);
      }
      mount.removeChild(ctx.page);
      ctx.body.innerHTML = '';
      mount.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;width:1px;height:1px;overflow:hidden;';
      return { header: header, footer: footer };
    }

    function splitContinuation(el, totalH, startOffset, w, cutInfo) {
      var elLh = getElementLineHeightPx(el);
      var minOrphanH = minOrphan * elLh;
      var cutHasRich = cutInfoHasRich(cutInfo);
      var capMax = pageHPx + marginTolPx;
      var offset = startOffset;
      var guard = 0;
      while (offset < totalH && guard++ < 1000) {
        var rem = totalH - offset;
        var fitsAsFinal;
        if (cutInfo) {
          fitsAsFinal = rem <= capMax;
        } else {
          var fsnap = bestLineSnap(pageHPx, capMax, 0, 0, elLh);
          fitsAsFinal = rem <= fsnap.h;
        }
        if (fitsAsFinal) {
          curEls = [createClippedView(el, offset, totalH, w, 'booklet-clip-bottom', elLh)];
          curHeights = [rem];
          curGaps = [0];
          curGapFlex = [false];
          break;
        }
        var sliceEnd = null;
        if (cutInfo) {
          // Largest measured between-lines boundary that fits this page.
          for (var c = cutInfo.cuts.length - 1; c >= 0; c--) {
            var y = cutInfo.cuts[c];
            if (y <= offset + 1) break;
            if (y - offset > capMax) continue;
            var linesRest = countMeasuredLines(cutInfo.lines, y, Number.MAX_VALUE, cutHasRich);
            if (linesRest > 0 && linesRest < minOrphan) continue;
            sliceEnd = y;
            break;
          }
        }
        if (sliceEnd == null) {
          var snap = bestLineSnap(pageHPx, capMax, 0, 0, elLh);
          var sliceH = snap.h;
          var afterRem = totalH - offset - sliceH;
          if (afterRem > 0 && afterRem < minOrphanH && sliceH > minOrphanH) {
            var pullLines = minOrphan - Math.max(0, Math.floor(afterRem / elLh));
            sliceH = Math.max(elLh, sliceH - pullLines * elLh);
          }
          sliceEnd = offset + sliceH;
        }
        var cls = offset === 0 ? 'booklet-clip-top' : 'booklet-clip-mid';
        var clip = createClippedView(el, offset, sliceEnd, w, cls, elLh);
        var padBot = Math.max(-marginTolPx, pageHPx - (sliceEnd - offset));
        pushPage([clip], [0], 0, padBot);
        offset = sliceEnd;
      }
    }

    function placeOnNewPage(el, h, splittable, w, cutInfo) {
      if (h <= pageHPx + marginTolPx || !splittable) {
        curEls = [el];
        curHeights = [h];
        curGaps = [0];
        curGapFlex = [false];
      } else {
        splitContinuation(el, h, 0, w, cutInfo);
      }
    }

    function getCutInfoFor(item, el) {
      if (item.measureKey) {
        var sig = item.measureSig + '|cuts|w' + widthPx;
        var cached = flowHeightCache.get(item.measureKey + '#cuts');
        if (cached && cached.sig === sig) return cached.info;
        var info = measureLineCutPoints(el, widthPx);
        flowHeightCache.set(item.measureKey + '#cuts', { sig: sig, info: info });
        return info;
      }
      return measureLineCutPoints(el, widthPx);
    }

    for (var i = 0; i < flowItems.length; i++) {
      var item = flowItems[i];
      if (item.t === 'break') {
        flushPage();
        activePageFlags = {
          suppressPageNumber: !!item.suppressPageNumber,
          excludeFromPageCount: !!item.excludeFromPageCount,
        };
        continue;
      }
      if (item.t === 'blank') {
        flushPage();
        activePageFlags = { suppressPageNumber: false, excludeFromPageCount: false };
        pushPage([], [], 0, pageHPx, {
          blank: true,
          suppressPageNumber: true,
          excludeFromPageCount: true,
        });
        continue;
      }

      var el = item.el;
      var h;
      if (item.fixedHeightPx != null) {
        h = item.fixedHeightPx;
      } else if (item.measureKey) {
        var cacheSig = item.measureSig + '|w' + widthPx;
        var cached = flowHeightCache.get(item.measureKey);
        if (cached && cached.sig === cacheSig) {
          h = cached.h;
        } else {
          h = measureInContext(el, widthPx);
          flowHeightCache.set(item.measureKey, { sig: cacheSig, h: h });
        }
      } else {
        h = measureInContext(el, widthPx);
      }
      var gap = 0, gapFlex = false;

      if (curEls.length > 0) {
        if (item.internalGapPx != null && Number.isFinite(item.internalGapPx)) {
          gap = item.internalGapPx;
        } else {
          gap = mmToPx(pendingGapMm);
          gapFlex = true;
        }
      }

      if (item.forceBreakBefore && curEls.length) {
        flushPage();
        gap = 0;
        gapFlex = false;
      }

      var minGap = gapFlex ? Math.max(0, gap - gapFlexPx) : gap;
      var minTotal = calcContent(-gapFlexPx) + minGap + h;

      if (minTotal <= pageHPx + marginTolPx) {
        curEls.push(el);
        curHeights.push(h);
        curGaps.push(gap);
        curGapFlex.push(gapFlex);
      }
      else if (item.splittable && curEls.length > 0) {
        var minAbove = calcContent(-gapFlexPx) + minGap;
        var maxRemaining = pageHPx + marginTolPx - minAbove;

        if (maxRemaining >= 60) {
          var cutInfo = getCutInfoFor(item, el);
          var offsets = null;
          if (!cutInfo) {
            // Arithmetic fallback needs the title/footer offsets.
            if (item.measureKey) {
              var offSig = item.measureSig + '|off|w' + widthPx;
              var offCached = flowHeightCache.get(item.measureKey + '#off');
              if (offCached && offCached.sig === offSig) {
                offsets = { header: offCached.header, footer: offCached.footer };
              } else {
                offsets = measureBlockOffsets(el, widthPx);
                flowHeightCache.set(item.measureKey + '#off', { sig: offSig, header: offsets.header, footer: offsets.footer });
              }
            } else {
              offsets = measureBlockOffsets(el, widthPx);
            }
          }
          var elLineH = getElementLineHeightPx(el);
          var minOrphanH = minOrphan * elLineH;
          var cutHasRich = cutInfoHasRich(cutInfo);
          var deltas = [-gapFlexPx, 0, gapFlexPx];
          var best = null;

          for (var d = 0; d < deltas.length; d++) {
            var dt = deltas[d];
            var above = calcContent(dt) + (gapFlex ? Math.max(0, gap + dt) : gap);
            var avail = pageHPx - above;
            var maxA = pageHPx + marginTolPx - above;
            if (maxA < 20) continue;

            var splitH = null;
            if (cutInfo) {
              // Cut at the largest measured between-lines boundary that fits.
              for (var c = cutInfo.cuts.length - 1; c >= 0; c--) {
                var y = cutInfo.cuts[c];
                if (y > maxA) continue;
                if (y < 20) break;
                var linesFirst = countMeasuredLines(cutInfo.lines, 0, y, cutHasRich);
                if (linesFirst < minOrphan) break;
                var linesRest = countMeasuredLines(cutInfo.lines, y, Number.MAX_VALUE, cutHasRich);
                if (linesRest > 0 && linesRest < minOrphan) continue;
                splitH = y;
                break;
              }
              if (splitH == null) continue;
            } else {
              var snap = bestLineSnap(Math.max(0, avail), Math.max(0, maxA), offsets.header, offsets.footer, elLineH);
              if (snap.h < 20) continue;
              splitH = Math.min(snap.h, h);
              var textInFirst = splitH - (offsets.header || 0) - (offsets.footer || 0);
              if (textInFirst < minOrphanH && splitH < h) continue;
              var remainder = h - splitH;
              if (remainder > 0 && remainder < minOrphanH) continue;
            }
            var total = above + splitH;
            var absPad = Math.abs(pageHPx - total);

            if (!best || absPad < best.absPad) {
              best = {
                dt: dt, splitH: splitH, total: total, absPad: absPad,
                gAdj: gapFlex ? Math.max(0, gap + dt) : gap
              };
            }
          }

          if (best && best.splitH >= 20) {
            var clipTop = createClippedView(el, 0, best.splitH, widthPx, 'booklet-clip-top', elLineH);
            var adjGaps = buildAdjGaps(best.dt);
            adjGaps.push(best.gAdj);
            var els = curEls.slice();
            els.push(clipTop);
            var padBot = Math.max(-marginTolPx, pageHPx - best.total);
            pushPage(els, adjGaps, 0, padBot);

            curEls = [];
            curHeights = [];
            curGaps = [];
            curGapFlex = [];
            pendingGapMm = defaultGapMm;

            if (best.splitH < h) {
              splitContinuation(el, h, best.splitH, widthPx, cutInfo);
            }
          } else {
            flushPage();
            placeOnNewPage(el, h, true, widthPx, cutInfo);
          }
        } else {
          flushPage();
          placeOnNewPage(el, h, true, widthPx, getCutInfoFor(item, el));
        }
      }
      else if (item.splittable) {
        if (curEls.length) flushPage();
        placeOnNewPage(el, h, true, widthPx, getCutInfoFor(item, el));
      }
      else {
        if (curEls.length) flushPage();
        placeOnNewPage(el, h, false, widthPx, null);
      }

      if (item.gapMm != null) pendingGapMm = item.gapMm;
      else pendingGapMm = defaultGapMm;
    }

    if (curEls.length) {
      if (lastPageReservePx > 0) pageHPx -= lastPageReservePx;
      flushPage();
    }
    return pages;
  }

  function buildBookletSpreadViews(numPages) {
    var views = [];
    if (numPages <= 0) return views;
    views.push({ left: -1, right: 0 });
    for (var i = 1; i < numPages; i += 2) {
      views.push({ left: i, right: i + 1 < numPages ? i + 1 : -1 });
    }
    return views;
  }

  function cloneSpreadPageOrNull(pageDivs, numReal, idx) {
    if (idx >= 0 && idx < numReal) return pageDivs[idx].cloneNode(true);
    return null;
  }

  function spreadPageNaturalSize(pg) {
    var sizeAttr = pg && pg.dataset && pg.dataset.size;
    if (sizeAttr === 'A5') return { w: mmToPx(148), h: mmToPx(210) };
    return { w: mmToPx(210), h: mmToPx(297) };
  }

  function scaleBookletSpread(host) {
    var slots = host.querySelectorAll('.booklet-spread-slot');
    if (slots.length !== 2) return;
    var vp = host.querySelector('.booklet-spread-viewport');
    var vpW = vp ? vp.clientWidth : host.clientWidth;
    var slotW = Math.floor((vpW - 2) / 2);
    var vpH = vp ? vp.clientHeight : host.clientHeight;
    var slotH = Math.max(vpH - 4, 100);
    if (slotW <= 100 || slotH <= 100) {
      setTimeout(function () { scaleBookletSpread(host); }, 250);
      return;
    }
    var outers = [];
    var inners = [];
    var pgs = [];
    slots.forEach(function (slot) {
      var outer = slot.querySelector('.booklet-scale-outer');
      var inner = outer && outer.querySelector('.booklet-scale-inner');
      var pg = inner && inner.querySelector('.booklet-page');
      outers.push(outer);
      inners.push(inner);
      pgs.push(pg);
      if (outer && inner) {
        inner.style.transform = '';
        inner.style.width = '';
        inner.style.height = '';
        outer.style.width = '';
        outer.style.height = '';
        outer.style.minHeight = '';
      }
    });
    var has0 = !!pgs[0];
    var has1 = !!pgs[1];
    if (!has0 && !has1) return;
    var box0 = has0 ? spreadPageNaturalSize(pgs[0]) : { w: 1, h: 1 };
    var box1 = has1 ? spreadPageNaturalSize(pgs[1]) : { w: 1, h: 1 };
    var sc = 1;
    if (has0 && has1) {
      sc = Math.min(
        slotW / box0.w,
        slotH / box0.h,
        slotW / box1.w,
        slotH / box1.h,
        1
      );
    } else if (has0) {
      sc = Math.min(slotW / box0.w, slotH / box0.h, 1);
    } else {
      sc = Math.min(slotW / box1.w, slotH / box1.h, 1);
    }
    sc = Math.max(sc, 0.15);
    var scaledH = [];
    scaledH[0] = has0 ? box0.h * sc : 0;
    scaledH[1] = has1 ? box1.h * sc : 0;
    const maxScaledH = Math.max(scaledH[0], scaledH[1], 1);
    for (let i = 0; i < 2; i++) {
      const outer = outers[i];
      const inner = inners[i];
      const pg = pgs[i];
      if (!outer || !inner) continue;
      if (!pg) {
        outer.classList.add('booklet-scale-outer--empty');
        outer.style.width = '0';
        outer.style.height = maxScaledH + 'px';
        outer.style.minHeight = maxScaledH + 'px';
        continue;
      }
      outer.classList.remove('booklet-scale-outer--empty');
      const box = i === 0 ? box0 : box1;
      const nw = box.w;
      const nh = box.h;
      inner.style.width = nw + 'px';
      inner.style.height = nh + 'px';
      inner.style.transform = 'scale(' + sc + ')';
      inner.style.transformOrigin = 'top left';
      outer.style.width = nw * sc + 'px';
      outer.style.height = nh * sc + 'px';
    }
  }

  function updateBookletSpreadDisplay(host, pageDivs, views, index) {
    const label = host.querySelector('#bookletSpreadLabel');
    const leftSlot = host.querySelector('.booklet-spread-slot[data-side="left"]');
    const rightSlot = host.querySelector('.booklet-spread-slot[data-side="right"]');
    if (!leftSlot || !rightSlot || !views.length) return;
    const v = views[Math.max(0, Math.min(index, views.length - 1))];
    const n = pageDivs.length;
    leftSlot.innerHTML = '';
    rightSlot.innerHTML = '';
    const leftClone = cloneSpreadPageOrNull(pageDivs, n, v.left);
    if (leftClone) leftClone.dataset.bookletPageSourceIndex = String(v.left);
    const lo = document.createElement('div');
    lo.className = 'booklet-scale-outer' + (leftClone ? '' : ' booklet-scale-outer--empty');
    const li = document.createElement('div');
    li.className = 'booklet-scale-inner';
    if (leftClone) li.appendChild(leftClone);
    lo.appendChild(li);
    leftSlot.appendChild(lo);
    const rightClone = cloneSpreadPageOrNull(pageDivs, n, v.right);
    if (rightClone) rightClone.dataset.bookletPageSourceIndex = String(v.right);
    const ro = document.createElement('div');
    ro.className = 'booklet-scale-outer' + (rightClone ? '' : ' booklet-scale-outer--empty');
    const ri = document.createElement('div');
    ri.className = 'booklet-scale-inner';
    if (rightClone) ri.appendChild(rightClone);
    ro.appendChild(ri);
    rightSlot.appendChild(ro);
    if (label) {
      label.textContent =
        'Spread ' + (index + 1) + ' / ' + views.length;
    }
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        const runScale = function () {
          scaleBookletSpread(host);
        };
        if (document.fonts && document.fonts.ready) {
          document.fonts.ready.then(runScale).catch(runScale);
        } else {
          runScale();
        }
      });
    });
  }

  function mountBookletSpreadUi(root, pageDivs) {
    const n = pageDivs.length;
    if (n !== lastBookletSpreadPageCount) {
      bookletSpreadIndex = 0;
      lastBookletSpreadPageCount = n;
    }
    bookletSpreadViews = buildBookletSpreadViews(n);
    if (bookletSpreadIndex >= bookletSpreadViews.length) {
      bookletSpreadIndex = Math.max(0, bookletSpreadViews.length - 1);
    }

    const host = document.createElement('div');
    host.className = 'booklet-spread-host booklet-spread-ui';

    const nav = document.createElement('div');
    nav.className = 'booklet-spread-nav';
    const btnPrev = document.createElement('button');
    btnPrev.type = 'button';
    btnPrev.className = 'btn btn-sm btn-outline-secondary';
    btnPrev.innerHTML = '<i class="bi bi-chevron-left"></i> Previous sheet';
    const btnNext = document.createElement('button');
    btnNext.type = 'button';
    btnNext.className = 'btn btn-sm btn-outline-secondary';
    btnNext.innerHTML = 'Next sheet <i class="bi bi-chevron-right"></i>';
    const lab = document.createElement('span');
    lab.className = 'small text-muted';
    lab.id = 'bookletSpreadLabel';
    nav.appendChild(btnPrev);
    nav.appendChild(lab);
    nav.appendChild(btnNext);

    const vp = document.createElement('div');
    vp.className = 'booklet-spread-viewport';
    const leftSlot = document.createElement('div');
    leftSlot.className = 'booklet-spread-slot';
    leftSlot.dataset.side = 'left';
    const rightSlot = document.createElement('div');
    rightSlot.className = 'booklet-spread-slot';
    rightSlot.dataset.side = 'right';
    vp.appendChild(leftSlot);
    vp.appendChild(rightSlot);
    host.appendChild(nav);
    host.appendChild(vp);
    root.appendChild(host);

    function syncNavButtons() {
      btnPrev.disabled = bookletSpreadIndex <= 0;
      btnNext.disabled = bookletSpreadIndex >= bookletSpreadViews.length - 1;
    }
    host._syncNav = syncNavButtons;

    function goPrev() {
      if (bookletSpreadIndex <= 0) return;
      bookletSpreadIndex--;
      updateBookletSpreadDisplay(host, pageDivs, bookletSpreadViews, bookletSpreadIndex);
      syncNavButtons();
    }
    function goNext() {
      if (bookletSpreadIndex >= bookletSpreadViews.length - 1) return;
      bookletSpreadIndex++;
      updateBookletSpreadDisplay(host, pageDivs, bookletSpreadViews, bookletSpreadIndex);
      syncNavButtons();
    }
    btnPrev.addEventListener('click', goPrev);
    btnNext.addEventListener('click', goNext);

    host._bookletWheelLock = false;
    bookletWheelAccum = 0;
    vp.addEventListener(
      'wheel',
      function (e) {
        if (state.settings.previewDisplay !== 'booklet') return;
        e.preventDefault();
        if (host._bookletWheelLock) return;
        bookletWheelAccum += e.deltaY;
        if (bookletWheelAccum > 90) {
          bookletWheelAccum = 0;
          host._bookletWheelLock = true;
          goNext();
          setTimeout(function () {
            host._bookletWheelLock = false;
          }, 500);
        } else if (bookletWheelAccum < -90) {
          bookletWheelAccum = 0;
          host._bookletWheelLock = true;
          goPrev();
          setTimeout(function () {
            host._bookletWheelLock = false;
          }, 500);
        }
      },
      { passive: false }
    );

    window.addEventListener('resize', onWinResize);
    function onWinResize() {
      scaleBookletSpread(host);
    }
    host._bookletCleanup = function () {
      window.removeEventListener('resize', onWinResize);
    };

    updateBookletSpreadDisplay(host, pageDivs, bookletSpreadViews, bookletSpreadIndex);
    syncNavButtons();
  }

  

  async function renderPreview() {
    if (document.fonts) {
      var _ff = fontStackFor(state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT);
      try { await document.fonts.load('400 12pt ' + _ff); } catch(e){}
      try { await document.fonts.load('italic 400 12pt ' + _ff); } catch(e){}
      try { await document.fonts.load('600 12pt ' + _ff); } catch(e){}
      // Load every selected chant underlay font before Exsurge measures lyrics.
      var chantFontKeys = new Set([state.settings.fontFamilyKey || BOOKLET_DEFAULT_FONT]);
      state.blocks.forEach(function (block) {
        if (block.type === 'chant_gabc') chantFontKeys.add(chantFontKeyFor(block));
      });
      for (const chantFontKey of chantFontKeys) {
        loadGoogleFont(chantFontKey);
        var chantFontStack = fontStackFor(chantFontKey);
        try { await document.fonts.load('400 13px ' + chantFontStack); } catch(e){}
        try { await document.fonts.load('700 13px ' + chantFontStack); } catch(e){}
      }
      await document.fonts.ready;
    }
    var root = document.getElementById('previewPages');
    var store = document.getElementById('bookletPageStore');
    if (!root) return;
    var myTok = ++previewToken;
    var size = state.settings.pageSize;
    var prevHost = root.querySelector('.booklet-spread-host');
    if (prevHost && prevHost._bookletCleanup) prevHost._bookletCleanup();
    exportPageElements = [];
    if (store) store.innerHTML = '';

    if (!state.blocks.length) {
      const hint = document.createElement('div');
      hint.className = 'booklet-page';
      hint.dataset.placeholder = 'true';
      hint.dataset.size = size;
      const inner = document.createElement('div');
      inner.className = 'page-inner-flow text-muted text-center py-5';
      inner.innerHTML =
        '<p>Add sections from the left.</p><p class="small">Use <strong>Chant (paste GABC)</strong> with text from <a href="https://bbloomf.github.io/jgabc/propers.html" target="_blank" rel="noopener">Ben Bloomfield’s propers tool</a>.</p>';
      root.innerHTML = '';
      root.appendChild(hint);
      return;
    }

    // Keep old pages in the DOM so scrollTop is preserved, but remove them from
    // layout (display:none) so getBoundingClientRect calls during build/paginate
    // don't reflow an 11k-node tree on every keypress.
    var savedScrollTop = root.scrollTop;
    root.classList.add('booklet-preview--rebuilding');
    root.style.display = 'none';
    document.body.classList.add('booklet-rebuilding');

    var flow, pageDivs;
    try {
      try {
        flow = await buildFlowList();
      } catch (e) {
        console.error(e);
        root.style.display = '';
        root.classList.remove('booklet-preview--rebuilding');
        root.innerHTML = '<p class="text-danger small">Layout error: ' + escapeHtml(e.message || String(e)) + '</p>';
        return;
      }
      if (myTok !== previewToken) {
        root.style.display = '';
        root.classList.remove('booklet-preview--rebuilding');
        return;
      }

      var widthPx = getContentWidthPx();
      var pageHPx = getMaxPageBodyHeightPx();
      var marginTopPx = mmToPx(getBookletMarginTopMm());
      var marginBotPx = mmToPx(getBookletMarginBottomMm());
      var pageResults = paginateFlow(flow, widthPx, pageHPx, bookletFooterReservePx());

      pageDivs = pageResults.map(function (pg) {
        var page = document.createElement('div');
        page.className = 'booklet-page';
        page.dataset.size = size;
        if (pg.blank) {
          page.classList.add('booklet-page--blank');
          page.dataset.blankPage = 'true';
        }
        if (pg.suppressPageNumber) page.dataset.suppressPageNumber = 'true';
        if (pg.excludeFromPageCount) page.dataset.excludeFromCount = 'true';
        if (pg.padTopAdjust || pg.padBottomAdjust) {
          page.style.paddingTop = (marginTopPx + (pg.padTopAdjust || 0)) + 'px';
          page.style.paddingBottom = (marginBotPx + (pg.padBottomAdjust || 0)) + 'px';
        }
        var inner = document.createElement('div');
        inner.className = 'page-inner-flow';
        var body = document.createElement('div');
        body.className = 'booklet-page-body';
        pg.elements.forEach(function (el, idx) {
          el.style.marginTop = (pg.adjustedGaps[idx] || 0) + 'px';
          el.style.marginBottom = (el.dataset && el.dataset.spacerMb) ? el.dataset.spacerMb + 'px' : '0';
          body.appendChild(el);
        });
        inner.appendChild(body);
        page.appendChild(inner);
        return page;
      });

      // Restore to layout, swap content, restore scroll.
      root.style.display = '';
      root.innerHTML = '';
      root.classList.remove('booklet-preview--rebuilding');

      if (!pageDivs.length) {
        root.innerHTML = '<p class="text-muted small px-2">Nothing to show yet.</p>';
        exportPageElements = [];
        return;
      }

      pageDivs.forEach(function (p) {
        var body = p.querySelector('.booklet-page-body');
        if (!body) return;
        var children = body.children;
        var allPdf = children.length > 0;
        for (var ci = 0; ci < children.length; ci++) {
          if (!children[ci].classList.contains('booklet-pdf-page-unit')) { allPdf = false; break; }
        }
        if (allPdf) p.classList.add('booklet-page--pdf-full');
      });

      appendCreditsFooterToLastPage(pageDivs);
      applyPageNumbers(pageDivs);

      exportPageElements = pageDivs;

      var display = state.settings.previewDisplay === 'booklet' ? 'booklet' : 'scroll';
      if (display === 'scroll') {
        pageDivs.forEach(function (p) { root.appendChild(p); });
      } else {
        if (store) pageDivs.forEach(function (p) { store.appendChild(p); });
        mountBookletSpreadUi(root, pageDivs);
      }

      if (selectedBlockId && scrollToBlockAfterRender) {
        scrollToBlockAfterRender = false;
        setTimeout(function () { scrollPreviewToBlock(selectedBlockId); }, 150);
      } else {
        scrollToBlockAfterRender = false;
        // Restore scroll after the browser has reflowed the new content.
        requestAnimationFrame(function () { root.scrollTop = savedScrollTop; });
      }
    } finally {
      // Always remove the rebuilding indicator, regardless of how we exit.
      document.body.classList.remove('booklet-rebuilding');
    }
  }

  function switchDisplayMode() {
    var root = document.getElementById('previewPages');
    var store = document.getElementById('bookletPageStore');
    if (!root) return;
    if (!exportPageElements || !exportPageElements.length) {
      return;
    }
    var prevHost = root.querySelector('.booklet-spread-host');
    if (prevHost && prevHost._bookletCleanup) prevHost._bookletCleanup();
    root.innerHTML = '';
    if (store) store.innerHTML = '';
    var display = state.settings.previewDisplay === 'booklet' ? 'booklet' : 'scroll';
    if (display === 'scroll') {
      exportPageElements.forEach(function (p) { root.appendChild(p); });
    } else {
      exportPageElements.forEach(function (p) { store.appendChild(p); });
      mountBookletSpreadUi(root, exportPageElements);
    }
  }

  var _richToolbarId = 0;
  function richToolbarHtml(tbClass) {
    var uid = 'richSpecial' + (++_richToolbarId);
    var fontOpts = '<option value="" selected>Font\u2026</option><option value="inherit">Default</option>';
    var groups = { Serif: [], 'Sans-serif': [], Monospace: [] };
    Object.keys(BOOKLET_FONTS).forEach(function (f) {
      var cat = BOOKLET_FONTS[f];
      var label = cat === 'serif' ? 'Serif' : cat === 'sans-serif' ? 'Sans-serif' : 'Monospace';
      groups[label].push(f);
    });
    Object.keys(groups).forEach(function (label) {
      if (!groups[label].length) return;
      fontOpts += '<optgroup label="' + label + '">';
      groups[label].forEach(function (f) { fontOpts += '<option value="' + f + '">' + f + '</option>'; });
      fontOpts += '</optgroup>';
    });
    return '<div class="booklet-rich-toolbar ' + tbClass + '" data-rich-toolbar-root>' +
      '<div class="d-flex flex-wrap align-items-center" style="gap:2px 6px">' +
        '<div class="btn-group btn-group-sm" role="group">' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="bold" title="Bold"><strong>B</strong></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="italic" title="Italic"><em>I</em></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="underline" title="Underline"><u>U</u></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="smallCaps" title="Small caps" style="font-variant:small-caps;font-size:0.68rem;line-height:1.5">Sc</button>' +
        '</div>' +
        '<div class="btn-group btn-group-sm" role="group">' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="justifyLeft" title="Align left"><i class="bi bi-text-left"></i></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="justifyCenter" title="Centre"><i class="bi bi-text-center"></i></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="justifyRight" title="Align right"><i class="bi bi-text-right"></i></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="justifyFull" title="Justify"><i class="bi bi-justify"></i></button>' +
        '</div>' +
        '<div class="btn-group btn-group-sm" role="group">' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="insertOrderedList" title="Numbered list"><i class="bi bi-list-ol"></i></button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-cmd="insertUnorderedList" title="Bullet list"><i class="bi bi-list-ul"></i></button>' +
        '</div>' +
        '<div class="d-flex align-items-center btn-group-sm" style="gap:2px" title="Set start number of the current numbered list">' +
          '<label class="text-muted" style="font-size:0.6rem;white-space:nowrap">Start #</label>' +
          '<input type="number" min="1" max="9999" step="1" value="1" class="form-control form-control-sm py-0 booklet-rich-list-start" style="width:3.2rem;height:1.55rem;font-size:0.7rem">' +
        '</div>' +
      '</div>' +
      '<div class="d-flex flex-wrap align-items-center" style="gap:2px 4px">' +
        '<input type="color" class="booklet-rich-color-pick" value="#000000" title="Text colour" style="width:1.55rem;height:1.55rem;padding:1px;border-radius:3px">' +
        '<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-1" style="font-size:0.6rem;line-height:1.3;height:1.55rem" data-toggle-special="' + uid + '" title="Special characters">' +
          '<i class="bi bi-chevron-right" style="font-size:0.5rem"></i> \u266D' +
        '</button>' +
      '</div>' +
      '<div class="d-none flex-wrap align-items-center" style="gap:2px 4px" id="' + uid + '">' +
        '<div class="btn-group btn-group-sm" role="group">' +
          '<button type="button" class="btn btn-light border py-0 px-1 versiculum" data-rich-insert="v" title="Versicle (\\V.)">v</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1 versiculum" data-rich-insert="r" title="Response (\\R.)">r</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1 versiculum" data-rich-insert="a" title="Antiphon (\\A.)">a</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert="+" title="Maltese Cross (\\+)">\u2720</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u2020" title="Dagger">\u2020</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="*" title="Asterisk">*</button>' +
        '</div>' +
        '<div class="btn-group btn-group-sm" role="group" title="Latin ligatures (best with Gentium Plus, Cardo, or EB Garamond)">' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u00E6" title="ae ligature">\u00E6</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u0153" title="oe ligature">\u0153</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u01FD" title="ae with acute">\u01FD</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u0153\u0301" title="oe with acute">\u0153\u0301</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u00C6" title="AE">\u00C6</button>' +
          '<button type="button" class="btn btn-light border py-0 px-1" data-rich-insert-text="\u0152" title="OE">\u0152</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function editorLayoutPanelHtml(b, showGap, showFont) {
    const fs = b.fontScale != null ? b.fontScale : DEFAULT_BLOCK_FONT_SCALE;
    if (!showFont) return '';
    return `
        <div class="border rounded booklet-layout-compact bg-light small mb-1">
          <label class="form-label small mb-0">Text size (&times; body)</label>
          <input type="range" class="form-range" id="edBlockFontScale" min="0.75" max="1.5" step="0.05" value="${fs}">
        </div>`;
  }

  function wireEditorSectionLayout(panel, b, showGap, showFont) {
    const fsEl = panel.querySelector('#edBlockFontScale');
    const push = () => {
      if (showFont && fsEl) {
        const f = parseFloat(fsEl.value);
        b.fontScale = Number.isFinite(f)
          ? Math.min(1.5, Math.max(0.75, f))
          : DEFAULT_BLOCK_FONT_SCALE;
      }
      scheduleAutosave();
      markLayoutStale();
      renderBlockList();
    };
    fsEl?.addEventListener('input', push);
  }

  function moveBlock(blockId, delta) {
    const i = state.blocks.findIndex((x) => x.id === blockId);
    if (i < 0) return;
    const j = i + delta;
    if (j < 0 || j >= state.blocks.length) return;
    const t = state.blocks[i];
    state.blocks[i] = state.blocks[j];
    state.blocks[j] = t;
    scheduleAutosave();
    renderBlockList();
    markLayoutStale();
  }

  var INSERT_MENU_ITEMS = [
    { type: 'rubric', icon: 'bi-person-arms-up', label: 'Rubric' },
    { type: 'reading', icon: 'bi-text-paragraph', label: 'Text' },
    { type: 'title', icon: 'bi-text-center', label: 'Title rule' },
    { type: 'chant_gabc', icon: 'bi-music-note-beamed', label: 'Chant (GABC)' },
    { type: 'image', icon: 'bi-image', label: 'Image' },
    { type: 'edition_pdf', icon: 'bi-file-earmark-pdf', label: 'Polyphony edition PDF' },
    { type: 'page_break', icon: 'bi-file-earmark-break', label: 'Force page break' },
    { type: 'blank_page', icon: 'bi-file-earmark', label: 'Blank page' },
    { type: 'abc_notation', icon: 'bi-music-note-list', label: 'Music (ABC notation)' },
    { type: 'spacer', icon: 'bi-arrows-expand', label: 'Vertical spacer' },
    { type: 'hr', icon: 'bi-hr', label: 'Horizontal rule' },
  ];

  function createInsertZone(insertIdx) {
    var zone = document.createElement('div');
    zone.className = 'booklet-insert-zone';
    zone.dataset.insertIdx = insertIdx;
    var line = document.createElement('div');
    line.className = 'booklet-insert-line';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'booklet-insert-btn';
    btn.innerHTML = '<i class="bi bi-plus-circle-fill"></i>';
    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var existing = document.querySelector('.booklet-insert-menu');
      if (existing) {
        existing.closest('.booklet-insert-zone')?.classList.remove('menu-open');
        existing.remove();
      }
      var blockList = document.getElementById('blockList');
      zone.classList.add('menu-open');
      if (blockList) blockList.classList.add('insert-zones-suppressed');
      var menu = document.createElement('div');
      menu.className = 'booklet-insert-menu';
      function closeMenu() {
        if (menu.parentNode) menu.remove();
        zone.classList.remove('menu-open');
        if (blockList) blockList.classList.remove('insert-zones-suppressed');
        document.removeEventListener('mousedown', outsideDismiss, true);
      }
      function outsideDismiss(e) {
        var inMenu = menu.contains(e.target);
        var inBtn = btn.contains(e.target);
        if (inMenu || inBtn) return;
        closeMenu();
      }
      INSERT_MENU_ITEMS.forEach(function (item) {
        var mb = document.createElement('button');
        mb.type = 'button';
        mb.innerHTML = '<i class="bi ' + item.icon + ' me-2"></i>' + item.label;
        mb.addEventListener('click', function (e) {
          e.stopPropagation();
          closeMenu();
          addBlock(item.type, insertIdx);
        });
        menu.appendChild(mb);
      });
      var btnRect = btn.getBoundingClientRect();
      menu.style.position = 'fixed';
      menu.style.left = Math.max(0, btnRect.left + btnRect.width / 2 - 100) + 'px';
      menu.style.top = (btnRect.bottom + 4) + 'px';
      menu.style.transform = 'none';
      document.body.appendChild(menu);
      var menuRect = menu.getBoundingClientRect();
      if (menuRect.bottom > window.innerHeight - 8) {
        menu.style.top = Math.max(0, btnRect.top - menuRect.height - 4) + 'px';
      }
      setTimeout(function () {
        if (!menu.parentNode) {
          closeMenu();
          return;
        }
        document.addEventListener('mousedown', outsideDismiss, true);
      }, 0);
    });
    line.appendChild(btn);
    zone.appendChild(line);
    return zone;
  }

  var _blockListRenderSuppressed = false;
  var _blockListRenderPending = false;
  function renderBlockList() {
    if (_blockListRenderSuppressed) { _blockListRenderPending = true; return; }
    const el = document.getElementById('blockList');
    if (!el) return;
    el.innerHTML = '';
    var topDropdown = document.querySelector('#bookletSidebar > .dropdown');
    if (topDropdown) topDropdown.style.display = state.blocks.length ? 'none' : '';
    state.blocks.forEach((b, idx) => {
      el.appendChild(createInsertZone(idx));
      const row = document.createElement('div');
      row.className = 'booklet-block-row';

      const meta = blockTypeMeta(b);
      const line = blockListLinePreview(b);

      var div = document.createElement('div');
      div.className =
        'block-list-item' +
        (b.id === selectedBlockId ? ' active' : '') +
        (b.hidden ? ' opacity-50' : '');
      div.dataset.id = b.id;
      div.dataset.blockId = b.id;
      div.draggable = true;
      div.title = meta.label + ' \u2014 ' + line;
      div.setAttribute('aria-label', meta.label + ': ' + line);

      div.addEventListener('dragstart', function (ev) {
        ev.dataTransfer.setData('text/plain', b.id);
        ev.dataTransfer.effectAllowed = 'move';
        div.classList.add('dragging');
        // Pin scroll to the dragged row so any style change can't jump the list.
        var pinTop = div.getBoundingClientRect().top;
        var pinScroll = el.scrollTop;
        requestAnimationFrame(function () {
          el.classList.add('block-list-dragging');
          var delta = div.getBoundingClientRect().top - pinTop;
          if (delta) el.scrollTop = pinScroll + delta;
        });
      });
      div.addEventListener('dragend', function () {
        div.classList.remove('dragging');
        el.classList.remove('block-list-dragging');
        el.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(function (d) {
          d.classList.remove('drag-over-top', 'drag-over-bottom');
        });
        el.querySelectorAll('.booklet-insert-zone.drag-over-zone').forEach(function (d) {
          d.classList.remove('drag-over-zone');
        });
      });

      if (meta.noIcon) {
        div.style.background = meta.itemBg || '#e9ecef';
        div.style.justifyContent = 'center';
        div.style.fontStyle = 'italic';
        div.style.color = '#6c757d';
        div.style.fontSize = '0.65rem';
        div.style.borderStyle = 'dashed';
      }

      var badge = null;
      if (!meta.noIcon) {
        badge = document.createElement('span');
        badge.className = 'booklet-block-type-badge';
        badge.style.backgroundColor = meta.color;
        badge.title = meta.label;
        badge.setAttribute('aria-hidden', 'true');
        var ic = document.createElement('i');
        ic.className = 'bi ' + meta.icon;
        badge.appendChild(ic);
      }

      var textEl = document.createElement('span');
      textEl.className = 'booklet-block-preview-text';
      textEl.textContent = meta.noIcon ? ('— ' + line + ' —') : line;
      if (b.type === 'title' && b.titleSmallCaps !== false) textEl.style.fontVariant = 'small-caps';

      var actions = document.createElement('span');
      actions.className = 'booklet-block-actions';
      var vis = document.createElement('button');
      vis.type = 'button';
      vis.className = 'btn';
      vis.title = b.hidden ? 'Show' : 'Hide';
      vis.innerHTML = b.hidden ? '<i class="bi bi-eye-slash"></i>' : '<i class="bi bi-eye"></i>';
      vis.addEventListener('click', function (ev) {
        ev.stopPropagation();
        b.hidden = !b.hidden;
        scheduleAutosave();
        renderBlockList();
        markLayoutStale();
        syncPreviewHiddenOverlays();
      });
      var dup = document.createElement('button');
      dup.type = 'button';
      dup.className = 'btn';
      dup.title = 'Duplicate';
      dup.innerHTML = '<i class="bi bi-copy"></i>';
      dup.addEventListener('click', function (ev) {
        ev.stopPropagation();
        duplicateBlock(b.id);
      });
      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn booklet-action-danger';
      rm.title = 'Remove';
      rm.innerHTML = '<i class="bi bi-trash3"></i>';
      rm.addEventListener('click', function (ev) {
        ev.stopPropagation();
        state.blocks = state.blocks.filter(function (x) { return x.id !== b.id; });
        if (selectedBlockId === b.id) selectedBlockId = null;
        scheduleAutosave();
        renderBlockList();
        renderEditor();
        markLayoutStale();
      });
      actions.appendChild(vis);
      actions.appendChild(dup);
      actions.appendChild(rm);

      if (badge) div.appendChild(badge);
      div.appendChild(textEl);
      div.appendChild(actions);
      div.addEventListener('click', function (e) {
        if (e.target.closest('.booklet-block-actions')) return;
        selectedBlockId = b.id;
        var edP = document.getElementById('bookletEditorPane');
        if (edP) edP.classList.remove('booklet-pane-editor--collapsed');
        renderBlockList();
        renderEditor();
        scrollToBlockAfterRender = true;
        setTimeout(function () { scrollPreviewToBlock(b.id); }, 100);
      });
      row.appendChild(div);

      el.appendChild(row);
    });
    if (state.blocks.length) {
      el.appendChild(createInsertZone(state.blocks.length));
    }

  }

  function renderEditor() {
    const panel = document.getElementById('editorPanel');
    if (!panel) return;
    // Clean up any selectionchange listener from the previous toolbar before replacing the panel.
    panel.querySelectorAll('[data-rich-toolbar-root]').forEach(function (tb) {
      if (tb._richCleanup) tb._richCleanup();
    });
    const b = state.blocks.find((x) => x.id === selectedBlockId);
    if (!b) {
      panel.innerHTML =
        '<p class="text-muted small mb-0" title="Choose a section in the list above, or use Add section.">Select a section or add one.</p>';
      return;
    }
    if (b.type === 'page_break') {
      var suppress = !!b.suppressPageNumber;
      var exclude = suppress && b.excludeFromPageCount !== false;
      panel.innerHTML =
        '<p class="small text-muted mb-2">Starts a new page after the previous section.</p>' +
        '<div class="form-check mb-1">' +
        '<input class="form-check-input" type="checkbox" id="edBreakSuppressPn"' + (suppress ? ' checked' : '') + '>' +
        '<label class="form-check-label small" for="edBreakSuppressPn">No page number on the following page</label>' +
        '</div>' +
        '<div class="form-check mb-0">' +
        '<input class="form-check-input" type="checkbox" id="edBreakExcludeCount"' + (exclude ? ' checked' : '') + (suppress ? '' : ' disabled') + '>' +
        '<label class="form-check-label small" for="edBreakExcludeCount">Don\u2019t count that page toward numbering</label>' +
        '</div>' +
        '<p class="small text-muted mt-2 mb-0">Use for inside covers / front matter: break with both options on, then your small-print blocks (all pages until the next break stay unnumbered), then a normal page break before the Mass.</p>';
      var chkSup = panel.querySelector('#edBreakSuppressPn');
      var chkEx = panel.querySelector('#edBreakExcludeCount');
      function syncBreakFlags() {
        b.suppressPageNumber = !!(chkSup && chkSup.checked);
        if (!b.suppressPageNumber) {
          b.excludeFromPageCount = false;
          if (chkEx) { chkEx.checked = false; chkEx.disabled = true; }
        } else {
          if (chkEx) chkEx.disabled = false;
          b.excludeFromPageCount = !!(chkEx && chkEx.checked);
        }
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      }
      if (chkSup) chkSup.addEventListener('change', function () {
        if (chkSup.checked && chkEx && !chkEx.checked) chkEx.checked = true;
        syncBreakFlags();
      });
      if (chkEx) chkEx.addEventListener('change', syncBreakFlags);
      return;
    }
    if (b.type === 'blank_page') {
      panel.innerHTML =
        '<p class="small text-muted mb-0">Inserts one completely blank page. Its page number is suppressed and it is not counted toward numbering (so the next numbered page continues the sequence cleanly).</p>';
      return;
    }
    if (b.type === 'spacer') {
      var sh = b.heightMm != null ? b.heightMm : 10;
      panel.innerHTML =
        '<label class="form-label small mb-1">Spacer height (mm)</label>' +
        '<input type="number" class="form-control form-control-sm" id="edSpacerHeight" min="-100" max="100" step="1" value="' + sh + '">' +
        '<p class="small text-muted mt-1 mb-0">Unbreakable vertical space. Use a negative value to tighten the gap between blocks (pulls the following block up).</p>';
      var inp = panel.querySelector('#edSpacerHeight');
      if (inp) inp.addEventListener('change', function () {
        b.heightMm = parseBoundedNumber(inp.value, -100, 100, 10);
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      return;
    }
    if (b.type === 'hr') {
      var hlc = /^#[0-9a-f]{6}$/i.test(String(b.hrLineColor || '').trim()) ? String(b.hrLineColor).trim() : '#adb5bd';
      panel.innerHTML =
        '<label class="form-label small mb-1" for="edHrColor">Rule colour</label>' +
        '<input type="color" id="edHrColor" class="form-control form-control-color w-100 mb-2" value="' + escapeAttr(hlc) + '">' +
        '<p class="small text-muted mb-0">Full-width horizontal rule — same style as a title rule but with no text.</p>';
      var hrColorInp = panel.querySelector('#edHrColor');
      if (hrColorInp) hrColorInp.addEventListener('input', function () {
        var cv = hrColorInp.value;
        b.hrLineColor = /^#[0-9a-f]{6}$/i.test(cv) ? cv : '#adb5bd';
        scheduleAutosave();
        markLayoutStale();
      });
      return;
    }
    if (b.type === 'abc_notation') {
      var abcScale = b.abcScale != null ? b.abcScale : 0.7;
      var abcWidth = b.abcStaffWidth != null ? b.abcStaffWidth : 100;
      var abcGapMm = b.abcSystemGapMm != null ? b.abcSystemGapMm : 2;
      var abcMinPad = b.abcMinPadding != null ? b.abcMinPadding : 0;
      var abcTitleGap = b.sectionTitleGapMm != null ? b.sectionTitleGapMm : 1;
      var abcTlp = b.abcTranslationLeftPct != null ? b.abcTranslationLeftPct : 60;
      var abcTgm = b.abcTranslationGapMm != null ? b.abcTranslationGapMm : 4;
      var abcTfs = b.abcTranslationFontSizePt != null ? b.abcTranslationFontSizePt : 11;
      var abcSColorVal = /^#[0-9a-f]{6}$/i.test(String(b.abcStaffColor||'').trim()) ? String(b.abcStaffColor).trim() : '#000000';
      var abcNColorVal = /^#[0-9a-f]{6}$/i.test(String(b.abcNoteColor||'').trim()) ? String(b.abcNoteColor).trim() : '#000000';
      var abcFontSelection = b.abcTextFont && BOOKLET_FONT_STACKS[b.abcTextFont] != null ? b.abcTextFont : 'body';
      var abcFontOptions = Object.keys(BOOKLET_FONTS).map(function (fontName) {
        return '<option value="' + escapeAttr(fontName) + '"' +
          (abcFontSelection === fontName ? ' selected' : '') + '>' + escapeHtml(fontName) + '</option>';
      }).join('');

      panel.innerHTML =
        '<label class="form-label small mb-0">Label <span class="text-muted">(left panel only — not printed)</span></label>' +
        '<input type="text" class="form-control form-control-sm mb-1" id="edAbcLabel" value="' + escapeAttr(b.abcLabel || '') + '" placeholder="Uses ABC T: title if blank">' +
        '<div class="row g-1 mb-1">' +
          '<div class="col"><label class="form-label small mb-0">Section title <span class="text-muted">(opt.)</span></label>' +
            '<input type="text" class="form-control form-control-sm" id="edAbcSecTitle" placeholder="Bold heading" value="' + escapeAttr(b.sectionTitle || '') + '"></div>' +
          '<div class="col-auto" style="width:4.5rem"><label class="form-label small mb-0">Size</label>' +
            '<input type="number" class="form-control form-control-sm" id="edAbcTitleSize" min="6" max="36" step="0.5" value="' + (b.titleFontSizePt || 11) + '"></div>' +
        '</div>' +
        '<div class="row g-1 mb-1">' +
          '<div class="col"><label class="form-label small mb-0">Source ref <span class="text-muted">(opt.)</span></label>' +
            '<input type="text" class="form-control form-control-sm" id="edAbcSecSrc" placeholder="Right-aligned; *bold* _italic_" value="' + escapeAttr(b.sectionSourceRef || '') + '"></div>' +
          '<div class="col-auto" style="width:4.5rem"><label class="form-label small mb-0">Size</label>' +
            '<input type="number" class="form-control form-control-sm" id="edAbcSourceSize" min="6" max="36" step="0.5" value="' + (b.sourceFontSizePt || 9) + '"></div>' +
          '<div class="col-auto" style="width:3.2rem"><label class="form-label small mb-0">Col.</label>' +
            '<input type="color" class="form-control form-control-color form-control-sm w-100" id="edAbcSourceColor" value="' + escapeAttr(/^#[0-9a-f]{6}$/i.test(String(b.sourceColor || '').trim()) ? String(b.sourceColor).trim() : '#6c757d') + '"></div>' +
        '</div>' +
        '<div class="row g-1 mb-1"><div class="col-auto"><label class="form-label small mb-0" title="Space between the title/source row and the music below it.">Gap below title (mm)</label>' +
          '<input type="number" class="form-control form-control-sm" id="edAbcTitleGap" min="0" max="30" step="0.5" value="' + abcTitleGap + '" style="width:6rem"></div></div>' +
        '<label class="form-label small mb-1" for="edAbcText">ABC notation</label>' +
        '<textarea class="form-control form-control-sm font-monospace mb-1" rows="6" id="edAbcText" placeholder="X:1&#10;T:Title&#10;M:4/4&#10;K:C&#10;..."></textarea>' +
        '<div class="form-check mb-1">' +
          '<input class="form-check-input" type="checkbox" id="chkAbcShowTitle"' + (b.abcShowTitle ? ' checked' : '') + '>' +
          '<label class="form-check-label small" for="chkAbcShowTitle">Print T: title on page</label>' +
        '</div>' +
        '<label class="form-label small mb-0" for="edAbcTextFont">Text font</label>' +
        '<select id="edAbcTextFont" class="form-select form-select-sm mb-1">' +
          '<option value="body"' + (abcFontSelection === 'body' ? ' selected' : '') + '>Booklet font</option>' +
          abcFontOptions +
        '</select>' +
        '<div class="small border rounded px-2 py-1 mb-1 bg-light" style="font-size:0.72rem">' +
          '<div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Scale</span>' +
            '<input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" id="edAbcScaleNum" min="0.1" max="3" step="0.05" value="' + abcScale + '" style="width:3.5rem">' +
            '<input type="range" class="form-range flex-grow-1" id="edAbcScaleRange" min="0.1" max="3" step="0.05" value="' + abcScale + '"></div>' +
          '<div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Staff width %</span>' +
            '<input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" id="edAbcWidthNum" min="20" max="100" step="1" value="' + abcWidth + '" style="width:3.5rem">' +
            '<input type="range" class="form-range flex-grow-1" id="edAbcWidthRange" min="20" max="100" step="1" value="' + abcWidth + '"></div>' +
          '<div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem" title="Space between systems. The engraved gap inside the music is cropped away, so 0 sits systems flush and a negative value pulls them closer.">System gap mm</span>' +
            '<input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" id="edAbcGapNum" min="-8" max="20" step="0.1" value="' + abcGapMm + '" style="width:3.5rem">' +
            '<input type="range" class="form-range flex-grow-1" id="edAbcGapRange" min="-8" max="20" step="0.1" value="' + abcGapMm + '"></div>' +
          '<div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem" title="Minimum horizontal gap between notes. Raise this to stop bars with short lyrics (e.g. E-I-E-I-O) from collapsing together.">Min note gap</span>' +
            '<input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" id="edAbcMinPadNum" min="0" max="40" step="1" value="' + abcMinPad + '" style="width:3.5rem">' +
            '<input type="range" class="form-range flex-grow-1" id="edAbcMinPadRange" min="0" max="40" step="1" value="' + abcMinPad + '"></div>' +
          '<div class="form-check mb-0">' +
            '<input class="form-check-input" type="checkbox" id="chkAbcTimeBased"' + (b.abcTimeBased ? ' checked' : '') + '>' +
            '<label class="form-check-label" for="chkAbcTimeBased" title="Space notes purely by duration, ignoring lyric widths. Gives even, metronomic spacing (a whole note takes 4× a quarter note).">Even (time-based) spacing</label>' +
          '</div>' +
          '<div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Align</span>' +
            '<div class="btn-group btn-group-sm" role="group">' +
              '<button type="button" class="btn btn-light border py-0 px-2' + ((b.abcAlign || 'left') === 'left' ? ' active' : '') + '" data-abc-align="left" title="Align left"><i class="bi bi-text-left"></i></button>' +
              '<button type="button" class="btn btn-light border py-0 px-2' + (b.abcAlign === 'center' ? ' active' : '') + '" data-abc-align="center" title="Centre"><i class="bi bi-text-center"></i></button>' +
              '<button type="button" class="btn btn-light border py-0 px-2' + (b.abcAlign === 'right' ? ' active' : '') + '" data-abc-align="right" title="Align right"><i class="bi bi-text-right"></i></button>' +
            '</div></div>' +
          '<div class="d-flex align-items-center gap-2 mb-1"><span style="min-width:5.5rem">Staff colour</span>' +
            '<input type="color" id="edAbcStaffColor" class="form-control form-control-color" style="width:2.2rem;height:1.6rem;padding:2px" value="' + escapeAttr(abcSColorVal) + '">' +
            '<button type="button" class="btn btn-sm btn-outline-secondary py-0" id="edAbcStaffColorDef">Default</button></div>' +
          '<div class="d-flex align-items-center gap-2"><span style="min-width:5.5rem">Note colour</span>' +
            '<input type="color" id="edAbcNoteColor" class="form-control form-control-color" style="width:2.2rem;height:1.6rem;padding:2px" value="' + escapeAttr(abcNColorVal) + '">' +
            '<button type="button" class="btn btn-sm btn-outline-secondary py-0" id="edAbcNoteColorDef">Default</button></div>' +
        '</div>' +
        '<hr class="my-1"><small class="fw-semibold text-muted">Translation</small> <small class="text-muted">(one line per system; *bold* _italic_; // = line break)</small>' +
        '<div class="row g-1 mb-1 mt-1 align-items-end">' +
          '<div class="col"><label class="form-label small mb-0">Translation text</label></div>' +
          '<div class="col-auto" style="width:5.5rem"><label class="form-label small mb-0">Font pt</label>' +
            '<input type="number" class="form-control form-control-sm" id="edAbcTransSize" step="0.5" min="6" max="36" value="' + abcTfs + '"></div>' +
        '</div>' +
        '<textarea class="form-control form-control-sm font-monospace mb-1" rows="3" id="edAbcTrans" placeholder="One line per system…"></textarea>' +
        '<div class="border rounded p-2 bg-light small">' +
          '<label class="form-label small mb-1">Column split <span class="text-muted">(music width %)</span></label>' +
          '<input type="range" class="form-range" id="rngAbcSplit" min="20" max="80" step="1" value="' + abcTlp + '">' +
          '<div class="d-flex justify-content-between mb-1"><span>20%</span><span id="abcSplitVal">' + abcTlp + '%</span><span>80%</span></div>' +
          '<div class="form-check mb-1">' +
            '<input class="form-check-input" type="checkbox" id="chkAbcTransBorder"' + (b.abcTranslationBorder ? ' checked' : '') + '>' +
            '<label class="form-check-label" for="chkAbcTransBorder">Vertical line between columns</label>' +
          '</div>' +
          '<label class="form-label small mb-0">Space between columns (mm)</label>' +
          '<input type="number" class="form-control form-control-sm mb-1" id="inpAbcTransGap" min="0" max="20" value="' + abcTgm + '">' +
          '<label class="form-label small mb-0">Translation vert. align</label>' +
          '<select id="selAbcTransVAlign" class="form-select form-select-sm mb-1">' +
            '<option value="middle"' + ((b.abcTranslationVAlign||'middle')==='middle'?' selected':'') + '>Middle</option>' +
            '<option value="top"' + (b.abcTranslationVAlign==='top'?' selected':'') + '>Top</option>' +
            '<option value="bottom"' + (b.abcTranslationVAlign==='bottom'?' selected':'') + '>Bottom</option>' +
          '</select>' +
          '<label class="form-label small mb-0">Translation text align</label>' +
          '<select id="selAbcTransTextAlign" class="form-select form-select-sm">' +
            '<option value="left"' + ((b.abcTranslationTextAlign||'left')==='left'?' selected':'') + '>Left</option>' +
            '<option value="right"' + (b.abcTranslationTextAlign==='right'?' selected':'') + '>Right</option>' +
            '<option value="justify"' + (b.abcTranslationTextAlign==='justify'?' selected':'') + '>Justify</option>' +
          '</select>' +
        '</div>';

      // Label (list only, not printed)
      panel.querySelector('#edAbcLabel')?.addEventListener('input', function (e) {
        b.abcLabel = e.target.value;
        scheduleAutosave(); renderBlockList();
      });
      // Section heading
      panel.querySelector('#edAbcSecTitle')?.addEventListener('input', function (e) {
        b.sectionTitle = e.target.value;
        scheduleAutosave(); markLayoutStale(); renderBlockList();
      });
      panel.querySelector('#edAbcSecSrc')?.addEventListener('input', function (e) {
        b.sectionSourceRef = e.target.value;
        scheduleAutosave(); markLayoutStale(); renderBlockList();
      });
      panel.querySelector('#edAbcTitleSize')?.addEventListener('change', function (e) {
        var ts = parseFloat(e.target.value);
        b.titleFontSizePt = Number.isFinite(ts) ? Math.min(36, Math.max(6, ts)) : 11;
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcSourceSize')?.addEventListener('change', function (e) {
        var ss = parseFloat(e.target.value);
        b.sourceFontSizePt = Number.isFinite(ss) ? Math.min(36, Math.max(6, ss)) : 9;
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcSourceColor')?.addEventListener('input', function (e) {
        var cv = e.target.value;
        b.sourceColor = /^#[0-9a-f]{6}$/i.test(cv) ? cv : '';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcTitleGap')?.addEventListener('change', function (e) {
        var g = parseFloat(e.target.value);
        b.sectionTitleGapMm = Number.isFinite(g) ? Math.min(30, Math.max(0, g)) : 1;
        scheduleAutosave(); markLayoutStale();
      });

      // ABC textarea (debounced, expensive)
      var abcTa = panel.querySelector('#edAbcText');
      var abcChangeTimer = null;
      if (abcTa) {
        abcTa.value = b.abcText || '';
        abcTa.addEventListener('input', function () {
          b.abcText = abcTa.value;
          scheduleAutosave();
          clearTimeout(abcChangeTimer);
          abcChangeTimer = setTimeout(function () { markLayoutStale(); renderBlockList(); }, 600);
        });
      }

      panel.querySelector('#chkAbcShowTitle')?.addEventListener('change', function (e) {
        b.abcShowTitle = e.target.checked;
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcTextFont')?.addEventListener('change', function () {
        var selectedFont = panel.querySelector('#edAbcTextFont').value;
        b.abcTextFont = BOOKLET_FONT_STACKS[selectedFont] != null ? selectedFont : 'body';
        if (b.abcTextFont !== 'body') loadGoogleFont(b.abcTextFont);
        scheduleAutosave(); markLayoutStale();
      });

      function wireAbcSlider(numId, rangeId, prop, min, max, fallback, isFloat) {
        var numEl = panel.querySelector('#' + numId);
        var rangeEl = panel.querySelector('#' + rangeId);
        function apply(v) {
          v = isFloat ? parseFloat(v) : parseInt(v, 10);
          if (!Number.isFinite(v)) return;
          v = Math.min(max, Math.max(min, v));
          b[prop] = v;
          if (numEl) numEl.value = v;
          if (rangeEl) rangeEl.value = v;
        }
        if (numEl) {
          numEl.addEventListener('input', function () { apply(numEl.value); scheduleAutosave(); markLayoutStale(); });
          numEl.addEventListener('change', function () { apply(numEl.value); scheduleAutosave(); markLayoutStale(); });
        }
        if (rangeEl) {
          rangeEl.addEventListener('input', function () { apply(rangeEl.value); scheduleAutosave(); markLayoutStale(); });
          rangeEl.addEventListener('change', function () { apply(rangeEl.value); scheduleAutosave(); markLayoutStale(); });
        }
      }
      wireAbcSlider('edAbcScaleNum', 'edAbcScaleRange', 'abcScale', 0.1, 3, 0.7, true);
      wireAbcSlider('edAbcWidthNum', 'edAbcWidthRange', 'abcStaffWidth', 20, 100, 100, false);
      wireAbcSlider('edAbcGapNum', 'edAbcGapRange', 'abcSystemGapMm', -8, 20, 2, true);
      wireAbcSlider('edAbcMinPadNum', 'edAbcMinPadRange', 'abcMinPadding', 0, 40, 0, false);

      panel.querySelector('#chkAbcTimeBased')?.addEventListener('change', function (e) {
        b.abcTimeBased = e.target.checked;
        scheduleAutosave(); markLayoutStale();
      });

      panel.querySelectorAll('[data-abc-align]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          b.abcAlign = btn.getAttribute('data-abc-align') || 'left';
          panel.querySelectorAll('[data-abc-align]').forEach(function (x) {
            x.classList.toggle('active', x === btn);
          });
          scheduleAutosave(); markLayoutStale();
        });
      });

      panel.querySelector('#edAbcStaffColor')?.addEventListener('input', function (e) {
        var v = e.target.value;
        b.abcStaffColor = /^#[0-9a-f]{6}$/i.test(v) ? v : '';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcStaffColorDef')?.addEventListener('click', function () {
        b.abcStaffColor = '';
        panel.querySelector('#edAbcStaffColor').value = '#000000';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcNoteColor')?.addEventListener('input', function (e) {
        var v = e.target.value;
        b.abcNoteColor = /^#[0-9a-f]{6}$/i.test(v) ? v : '';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#edAbcNoteColorDef')?.addEventListener('click', function () {
        b.abcNoteColor = '';
        panel.querySelector('#edAbcNoteColor').value = '#000000';
        scheduleAutosave(); markLayoutStale();
      });

      // Translation
      var abcTransTa = panel.querySelector('#edAbcTrans');
      if (abcTransTa) {
        abcTransTa.value = b.abcTranslation || '';
        abcTransTa.addEventListener('input', function () {
          b.abcTranslation = abcTransTa.value;
          scheduleAutosave(); markLayoutStale();
        });
      }
      panel.querySelector('#edAbcTransSize')?.addEventListener('change', function (e) {
        b.abcTranslationFontSizePt = Math.min(36, Math.max(6, parseFloat(e.target.value) || 11));
        scheduleAutosave(); markLayoutStale();
      });
      var rngAbcSplit = panel.querySelector('#rngAbcSplit');
      var abcSplitVal = panel.querySelector('#abcSplitVal');
      rngAbcSplit?.addEventListener('input', function () {
        b.abcTranslationLeftPct = parseInt(rngAbcSplit.value, 10) || 60;
        if (abcSplitVal) abcSplitVal.textContent = b.abcTranslationLeftPct + '%';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#chkAbcTransBorder')?.addEventListener('change', function (e) {
        b.abcTranslationBorder = e.target.checked;
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#inpAbcTransGap')?.addEventListener('change', function (e) {
        b.abcTranslationGapMm = Math.min(20, Math.max(0, parseFloat(e.target.value) || 4));
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#selAbcTransVAlign')?.addEventListener('change', function (e) {
        b.abcTranslationVAlign = e.target.value || 'middle';
        scheduleAutosave(); markLayoutStale();
      });
      panel.querySelector('#selAbcTransTextAlign')?.addEventListener('change', function (e) {
        b.abcTranslationTextAlign = e.target.value || 'left';
        scheduleAutosave(); markLayoutStale();
      });
      return;
    }
    if (b.type === 'title') {
      const tfk = b.titleFontKey != null ? String(b.titleFontKey) : '';
      const fontOpts =
        '<option value=""' +
        (tfk === '' ? ' selected' : '') +
        '>Same as booklet body</option>' +
        Object.keys(BOOKLET_FONTS)
          .map(function (k) {
            return (
              '<option value="' +
              escapeAttr(k) +
              '"' +
              (tfk === k ? ' selected' : '') +
              '>' +
              escapeHtml(k) +
              '</option>'
            );
          })
          .join('');
      const ttc = /^#[0-9a-f]{6}$/i.test(String(b.titleTextColor || '').trim())
        ? String(b.titleTextColor).trim()
        : '#000000';
      const tlc = /^#[0-9a-f]{6}$/i.test(String(b.titleLineColor || '').trim())
        ? String(b.titleLineColor).trim()
        : '#adb5bd';
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <label class="form-label small mb-1" for="edTitleText">Title text</label>
        <input type="text" class="form-control form-control-sm mb-2" id="edTitleText" value="${escapeAttr(b.text || '')}" placeholder="e.g. Kyrie">
        <div class="d-flex flex-wrap align-items-end gap-2 mb-2">
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Size pt</span>
            <input type="number" class="form-control form-control-sm" id="edTitleSizePt" min="6" max="36" step="0.5" value="${b.titleFontSizePt || 11}"></label>
          <div>
            <span class="form-label small mb-0 d-block">Style</span>
            <div class="btn-group btn-group-sm">
              <button type="button" class="btn btn-light border py-0 px-1 ${b.titleBold ? 'active' : ''}" id="btnTitleBold" title="Bold"><strong>B</strong></button>
              <button type="button" class="btn btn-light border py-0 px-1 ${b.titleItalic ? 'active' : ''}" id="btnTitleItalic" title="Italic"><em>I</em></button>
              <button type="button" class="btn btn-light border py-0 px-1 ${b.titleSmallCaps !== false ? 'active' : ''}" id="btnTitleSC" title="Small caps" style="font-variant:small-caps;font-size:0.72rem">Sc</button>
            </div>
          </div>
        </div>
        <label class="form-label small mb-1" for="edTitleFont">Font</label>
        <select id="edTitleFont" class="form-select form-select-sm mb-2">${fontOpts}</select>
        <div class="row g-2 mb-0">
          <div class="col-6">
            <label class="form-label small mb-0" for="edTitleTextCol">Text colour</label>
            <input type="color" id="edTitleTextCol" class="form-control form-control-color w-100" value="${escapeAttr(ttc)}">
          </div>
          <div class="col-6">
            <label class="form-label small mb-0" for="edTitleLineCol">Line colour</label>
            <input type="color" id="edTitleLineCol" class="form-control form-control-color w-100" value="${escapeAttr(tlc)}">
          </div>
        </div>
      `;
      const syncTitle = function () {
        b.text = panel.querySelector('#edTitleText').value;
        b.titleFontKey = panel.querySelector('#edTitleFont').value;
        var pts = parseFloat(panel.querySelector('#edTitleSizePt').value);
        b.titleFontSizePt = Number.isFinite(pts) ? Math.min(36, Math.max(6, pts)) : 11;
        b.titleBold = panel.querySelector('#btnTitleBold').classList.contains('active');
        b.titleItalic = panel.querySelector('#btnTitleItalic').classList.contains('active');
        b.titleSmallCaps = panel.querySelector('#btnTitleSC').classList.contains('active');
        const tc = panel.querySelector('#edTitleTextCol').value;
        b.titleTextColor = /^#[0-9a-f]{6}$/i.test(tc) ? tc : '#000000';
        const lc = panel.querySelector('#edTitleLineCol').value;
        b.titleLineColor = /^#[0-9a-f]{6}$/i.test(lc) ? lc : '#adb5bd';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      panel.querySelector('#edTitleText').addEventListener('input', syncTitle);
      panel.querySelector('#edTitleSizePt').addEventListener('input', syncTitle);
      panel.querySelector('#edTitleFont').addEventListener('change', syncTitle);
      panel.querySelector('#edTitleTextCol').addEventListener('input', syncTitle);
      panel.querySelector('#edTitleLineCol').addEventListener('input', syncTitle);
      ['btnTitleBold', 'btnTitleItalic', 'btnTitleSC'].forEach(function(id) {
        var btn = panel.querySelector('#' + id);
        if (btn) btn.addEventListener('click', function() {
          btn.classList.toggle('active');
          syncTitle();
        });
      });
      wireEditorSectionLayout(panel, b, true, false);
      return;
    }
    if (b.type === 'rubric') {
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <div class="d-flex flex-wrap align-items-end gap-2 mb-1">
          <label class="d-flex flex-column gap-0" style="width:3.25rem"><span class="form-label small mb-0">Colour</span>
            <input type="color" id="edRubricColor" class="form-control form-control-color form-control-sm" value="${escapeAttr(b.rubricColor || '#8b1538')}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Font pt</span>
            <input type="number" class="form-control form-control-sm" id="edRubricBodySize" min="6" max="36" step="0.5" value="${b.bodyFontSizePt || 11}"></label>
          <label class="d-flex flex-column gap-0" style="width:5rem"><span class="form-label small mb-0">Leading pt</span>
            <input type="number" class="form-control form-control-sm" id="edRubricLineHeight" min="6" max="50" step="0.5" value="${b.lineHeightPt || 16}"></label>
        </div>
        <label class="form-label small mb-0">Rubric text</label>
        ${richToolbarHtml('rubric-tb')}
        <div class="form-control form-control-sm booklet-rich-ed" contenteditable="true" id="edRichRubric"></div>
      `;
      const ed = panel.querySelector('#edRichRubric');
      ed.innerHTML = initialRichHtmlForEditor(b.text);
      const pushMeta = () => {
        var bs = parseFloat(panel.querySelector('#edRubricBodySize').value);
        b.bodyFontSizePt = Number.isFinite(bs) ? Math.min(36, Math.max(6, bs)) : 11;
        var lh = parseFloat(panel.querySelector('#edRubricLineHeight').value);
        b.lineHeightPt = Number.isFinite(lh) ? Math.min(50, Math.max(6, lh)) : 16;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      panel.querySelector('#edRubricBodySize').addEventListener('input', pushMeta);
      panel.querySelector('#edRubricLineHeight').addEventListener('input', pushMeta);
      var rcInp = panel.querySelector('#edRubricColor');
      if (rcInp) rcInp.addEventListener('input', function () {
        var v = rcInp.value;
        b.rubricColor = /^#[0-9a-f]{6}$/i.test(v) ? v : '#8b1538';
        scheduleAutosave();
        markLayoutStale();
      });
      wireEditorSectionLayout(panel, b, true, false);
      const push = () => {
        b.text = ed.innerHTML;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      bindRichToolbar(panel.querySelector('.rubric-tb'), ed, push);
    } else if (b.type === 'reading') {
      const split = b.parallelLeftPct != null ? b.parallelLeftPct : 50;
      const gap = b.parallelGapMm != null ? b.parallelGapMm : 4;
      const ornamentalCap = b.dropCapStyle === 'ornamental';
      const capColor = /^#[0-9a-f]{6}$/i.test(String(b.dropCapColor || '').trim())
        ? String(b.dropCapColor).trim()
        : '#000000';
      const capDecorationColor =
        /^#[0-9a-f]{6}$/i.test(String(b.dropCapDecorationColor || '').trim())
          ? String(b.dropCapDecorationColor).trim()
          : '#8b1538';
      const capSize = b.dropCapSizeEm != null
        ? Math.min(8, Math.max(1, Number(b.dropCapSizeEm) || 2.4))
        : (ornamentalCap ? 2.75 : 2.4);
      const capMarginValue = function (value, fallback) {
        return value != null && Number.isFinite(Number(value)) ? Number(value) : fallback;
      };
      const capMarginTop = capMarginValue(b.dropCapMarginTopEm, 0);
      const capMarginRight = capMarginValue(b.dropCapMarginRightEm, ornamentalCap ? 0.08 : 0.08);
      const capMarginBottom = capMarginValue(b.dropCapMarginBottomEm, 0);
      const capMarginLeft = capMarginValue(b.dropCapMarginLeftEm, 0);
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <div class="row g-1 mb-1">
          <div class="col"><label class="form-label small mb-0">Section title <span class="text-muted">(opt.)</span></label>
            <input type="text" class="form-control form-control-sm" id="edReadSecTitle" value="${escapeAttr(b.sectionTitle || '')}" placeholder="Bold heading"></div>
          <div class="col-auto" style="width:4.5rem"><label class="form-label small mb-0">Size</label>
            <input type="number" class="form-control form-control-sm" id="edReadTitleSize" min="6" max="36" step="0.5" value="${b.titleFontSizePt || 11}"></div>
        </div>
        <div class="row g-1 mb-1">
          <div class="col"><label class="form-label small mb-0">Source ref <span class="text-muted">(opt.)</span></label>
            <input type="text" class="form-control form-control-sm" id="edReadSecSource" value="${escapeAttr(b.sectionSourceRef || '')}" placeholder="Right-aligned; *bold* _italic_"></div>
          <div class="col-auto" style="width:4.5rem"><label class="form-label small mb-0">Size</label>
            <input type="number" class="form-control form-control-sm" id="edReadSourceSize" min="6" max="36" step="0.5" value="${b.sourceFontSizePt || 9}"></div>
          <div class="col-auto" style="width:3.2rem"><label class="form-label small mb-0">Col.</label>
            <input type="color" class="form-control form-control-color form-control-sm w-100" id="edReadSourceColor" value="${escapeAttr(/^#[0-9a-f]{6}$/i.test(String(b.sourceColor || '').trim()) ? String(b.sourceColor).trim() : '#6c757d')}"></div>
        </div>
        <div class="d-flex flex-wrap align-items-end gap-2 mb-1">
          <label class="d-flex flex-column gap-0" style="width:5rem"><span class="form-label small mb-0">Leading pt</span>
            <input type="number" class="form-control form-control-sm" id="edReadLineHeight" min="6" max="50" step="0.5" value="${b.lineHeightPt || 16}"></label>
          <label class="d-flex flex-column gap-0" style="width:6.5rem" title="Space between the title/source row and the text below it."><span class="form-label small mb-0">Gap below title</span>
            <input type="number" class="form-control form-control-sm" id="edReadTitleGap" min="0" max="30" step="0.5" value="${b.sectionTitleGapMm != null ? b.sectionTitleGapMm : 1}"></label>
          <label class="d-flex flex-column gap-0" style="width:7.5rem" title="Ornamental applies to enabled reading drop caps only. J and U automatically use the body font."><span class="form-label small mb-0">Drop cap style</span>
            <select class="form-select form-select-sm" id="selReadDropCapStyle">
              <option value="plain" ${b.dropCapStyle !== 'ornamental' ? 'selected' : ''}>Plain</option>
              <option value="ornamental" ${b.dropCapStyle === 'ornamental' ? 'selected' : ''}>Ornamental</option>
            </select></label>
        </div>
        <div class="d-flex flex-wrap align-items-end gap-2 mb-2">
          <label class="d-flex flex-column gap-0" style="width:4rem" title="Letter colour, independent of the reading text."><span class="form-label small mb-0">Letter</span>
            <input type="color" class="form-control form-control-color form-control-sm w-100" id="edReadDropCapColor" value="${escapeAttr(capColor)}"></label>
          <label class="d-flex flex-column gap-0" style="width:4rem" title="Floral decoration colour for ornamental initials."><span class="form-label small mb-0">Flowers</span>
            <input type="color" class="form-control form-control-color form-control-sm w-100" id="edReadDropCapDecorationColor" value="${escapeAttr(capDecorationColor)}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem" title="Drop-cap size relative to the surrounding text."><span class="form-label small mb-0">Size (em)</span>
            <input type="number" class="form-control form-control-sm" id="edReadDropCapSize" min="1" max="8" step="0.05" value="${capSize}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Top (em)</span>
            <input type="number" class="form-control form-control-sm" id="edReadDropCapMarginTop" min="-2" max="2" step="0.02" value="${capMarginTop}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Right (em)</span>
            <input type="number" class="form-control form-control-sm" id="edReadDropCapMarginRight" min="-1" max="3" step="0.02" value="${capMarginRight}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Bottom (em)</span>
            <input type="number" class="form-control form-control-sm" id="edReadDropCapMarginBottom" min="-2" max="2" step="0.02" value="${capMarginBottom}"></label>
          <label class="d-flex flex-column gap-0" style="width:4.5rem"><span class="form-label small mb-0">Left (em)</span>
            <input type="number" class="form-control form-control-sm" id="edReadDropCapMarginLeft" min="-1" max="3" step="0.02" value="${capMarginLeft}"></label>
        </div>
        <hr class="my-1"><div class="d-flex align-items-center gap-1 mb-1"><small class="fw-semibold text-muted">Original</small>
          <div class="form-check form-check-inline ms-2 mb-0">
            <input class="form-check-input" type="checkbox" id="chkDropCapOrig" ${b.dropCapOriginal ? 'checked' : ''}>
            <label class="form-check-label small" for="chkDropCapOrig">Drop cap</label>
          </div>
          <label class="ms-auto d-flex align-items-center gap-1"><small class="text-muted">pt</small>
            <input type="number" class="form-control form-control-sm" id="edReadOrigSize" min="6" max="36" step="0.5" value="${b.bodyFontSizePt || 11}" style="width:4rem"></label>
        </div>
        ${richToolbarHtml('read-tb-orig')}
        <div class="form-control form-control-sm booklet-rich-ed mb-1" contenteditable="true" id="edReadOrig"></div>
        <hr class="my-1"><div class="d-flex align-items-center gap-1 mb-1"><small class="fw-semibold text-muted">Translation</small><small class="text-muted">(parallel when filled)</small>
          <div class="form-check form-check-inline ms-2 mb-0">
            <input class="form-check-input" type="checkbox" id="chkDropCapTrans" ${b.dropCapTranslation ? 'checked' : ''}>
            <label class="form-check-label small" for="chkDropCapTrans">Drop cap</label>
          </div>
          <label class="ms-auto d-flex align-items-center gap-1"><small class="text-muted">pt</small>
            <input type="number" class="form-control form-control-sm" id="edReadTransSize" min="6" max="36" step="0.5" value="${b.translationFontSizePt || 11}" style="width:4rem"></label>
        </div>
        ${richToolbarHtml('read-tb-trans')}
        <div class="form-control form-control-sm booklet-rich-ed mb-1" contenteditable="true" id="edReadTrans"></div>
        <hr class="my-1">
        <div id="readParallelOpts" class="border rounded p-2 bg-light small">
          <div class="d-flex align-items-center gap-2 mb-1">
            <label class="form-label small mb-0">Column split <span class="text-muted">(original %)</span></label>
            <input type="number" class="form-control form-control-sm ms-auto" id="inpReadSplitNum" min="20" max="80" step="0.25" value="${split}" style="width:5rem">
          </div>
          <input type="range" class="form-range" id="rngReadSplit" min="20" max="80" step="0.25" value="${split}">
          <div class="form-check mt-2">
            <input class="form-check-input" type="checkbox" id="chkReadBorder" ${b.parallelBorder ? 'checked' : ''}>
            <label class="form-check-label" for="chkReadBorder">Vertical line between columns only</label>
          </div>
          <label class="form-label small mb-0 mt-2">Space between columns (mm)</label>
          <input type="number" class="form-control form-control-sm" id="inpReadGap" min="0" max="20" value="${gap}">
        </div>
      `;
      const edO = panel.querySelector('#edReadOrig');
      const edT = panel.querySelector('#edReadTrans');
      const rst = panel.querySelector('#edReadSecTitle');
      const rss = panel.querySelector('#edReadSecSource');
      edO.innerHTML = initialRichHtmlForEditor(b.text);
      edT.innerHTML = initialRichHtmlForEditor(b.translation);
      const pushMetaRead = () => {
        b.sectionTitle = rst ? rst.value : '';
        b.sectionSourceRef = rss ? rss.value : '';
        var ts = parseFloat(panel.querySelector('#edReadTitleSize').value);
        b.titleFontSizePt = Number.isFinite(ts) ? Math.min(36, Math.max(6, ts)) : 11;
        var srs = parseFloat(panel.querySelector('#edReadSourceSize').value);
        b.sourceFontSizePt = Number.isFinite(srs) ? Math.min(36, Math.max(6, srs)) : 9;
        var scv = panel.querySelector('#edReadSourceColor')?.value;
        b.sourceColor = /^#[0-9a-f]{6}$/i.test(scv || '') ? scv : '';
        var lh = parseFloat(panel.querySelector('#edReadLineHeight').value);
        b.lineHeightPt = Number.isFinite(lh) ? Math.min(50, Math.max(6, lh)) : 16;
        var rtg = parseFloat(panel.querySelector('#edReadTitleGap').value);
        b.sectionTitleGapMm = Number.isFinite(rtg) ? Math.min(30, Math.max(0, rtg)) : 1;
        var os = parseFloat(panel.querySelector('#edReadOrigSize').value);
        b.bodyFontSizePt = Number.isFinite(os) ? Math.min(36, Math.max(6, os)) : 11;
        var trs = parseFloat(panel.querySelector('#edReadTransSize').value);
        b.translationFontSizePt = Number.isFinite(trs) ? Math.min(36, Math.max(6, trs)) : 11;
        b.dropCapOriginal = !!panel.querySelector('#chkDropCapOrig')?.checked;
        b.dropCapTranslation = !!panel.querySelector('#chkDropCapTrans')?.checked;
        b.dropCapStyle = panel.querySelector('#selReadDropCapStyle')?.value === 'ornamental'
          ? 'ornamental'
          : 'plain';
        var dcc = panel.querySelector('#edReadDropCapColor')?.value;
        b.dropCapColor = /^#[0-9a-f]{6}$/i.test(dcc || '') ? dcc : '';
        var dcdc = panel.querySelector('#edReadDropCapDecorationColor')?.value;
        b.dropCapDecorationColor = /^#[0-9a-f]{6}$/i.test(dcdc || '') ? dcdc : '';
        const boundedCapInput = function (selector, min, max, fallback) {
          const number = parseFloat(panel.querySelector(selector)?.value);
          return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
        };
        b.dropCapSizeEm = boundedCapInput(
          '#edReadDropCapSize', 1, 8, b.dropCapStyle === 'ornamental' ? 2.75 : 2.4
        );
        b.dropCapMarginTopEm = boundedCapInput('#edReadDropCapMarginTop', -2, 2, 0);
        b.dropCapMarginRightEm = boundedCapInput('#edReadDropCapMarginRight', -1, 3, 0.08);
        b.dropCapMarginBottomEm = boundedCapInput('#edReadDropCapMarginBottom', -2, 2, 0);
        b.dropCapMarginLeftEm = boundedCapInput('#edReadDropCapMarginLeft', -1, 3, 0);
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      rst.addEventListener('input', pushMetaRead);
      rss.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadTitleSize').addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadSourceSize').addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadSourceColor')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadLineHeight').addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadTitleGap')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadOrigSize').addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadTransSize').addEventListener('input', pushMetaRead);
      panel.querySelector('#chkDropCapOrig')?.addEventListener('change', pushMetaRead);
      panel.querySelector('#chkDropCapTrans')?.addEventListener('change', pushMetaRead);
      panel.querySelector('#selReadDropCapStyle')?.addEventListener('change', function (event) {
        const ornamental = event.target.value === 'ornamental';
        if (b.dropCapSizeEm == null) {
          panel.querySelector('#edReadDropCapSize').value = ornamental ? '2.75' : '2.4';
        }
        if (!b.dropCapColor) {
          panel.querySelector('#edReadDropCapColor').value = '#000000';
        }
        if (!b.dropCapDecorationColor) {
          panel.querySelector('#edReadDropCapDecorationColor').value = '#8b1538';
        }
        pushMetaRead();
      });
      panel.querySelector('#edReadDropCapColor')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapDecorationColor')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapSize')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapMarginTop')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapMarginRight')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapMarginBottom')?.addEventListener('input', pushMetaRead);
      panel.querySelector('#edReadDropCapMarginLeft')?.addEventListener('input', pushMetaRead);
      const push = () => {
        b.text = edO.innerHTML;
        b.translation = edT.innerHTML;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      bindRichToolbar(panel.querySelector('.read-tb-orig'), edO, push);
      bindRichToolbar(panel.querySelector('.read-tb-trans'), edT, push);
      const rng = panel.querySelector('#rngReadSplit');
      const splitNum = panel.querySelector('#inpReadSplitNum');
      const chk = panel.querySelector('#chkReadBorder');
      const ig = panel.querySelector('#inpReadGap');
      const syncParallel = (source) => {
        var raw = parseFloat((source === 'num' ? splitNum : rng).value);
        b.parallelLeftPct = Number.isFinite(raw) ? Math.min(80, Math.max(20, raw)) : 50;
        if (source !== 'num' && splitNum) splitNum.value = b.parallelLeftPct;
        if (source !== 'rng' && rng) rng.value = b.parallelLeftPct;
        b.parallelBorder = !!chk.checked;
        let ggm = parseInt(ig.value, 10);
        if (!Number.isFinite(ggm)) {
          ggm = b.parallelGapMm != null ? b.parallelGapMm : 4;
        }
        b.parallelGapMm = Math.min(20, Math.max(0, ggm));
        scheduleAutosave();
        markLayoutStale();
      };
      rng.addEventListener('input', function() { syncParallel('rng'); });
      splitNum.addEventListener('change', function() { syncParallel('num'); });
      chk.addEventListener('change', function() { syncParallel(); });
      ig.addEventListener('input', function() { syncParallel(); });
      wireEditorSectionLayout(panel, b, true, false);
    } else if (b.type === 'image') {
      const iw = b.imageWidthPx != null ? Math.round(Number(b.imageWidthPx)) : 0;
      const ia = b.imageAlign === 'left' || b.imageAlign === 'right' ? b.imageAlign : 'center';
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <label class="form-label small mb-1" title="Shown only in the left section list, not on booklet pages. The image is stored as base64 inside the project JSON.">Section list name</label>
        <input type="text" class="form-control form-control-sm mb-1" id="edImgLabel" value="${escapeAttr(b.label || '')}" placeholder="e.g. Cover, Map — not shown in booklet">
        <label class="form-label small mb-1" for="edImgWidth" title="0 = as wide as the text column allows (max 100% of page body).">Width (px)</label>
        <input type="number" class="form-control form-control-sm mb-1" id="edImgWidth" min="0" max="4000" step="10" value="${iw > 0 ? iw : ''}" placeholder="0 = fit column">
        <label class="form-label small mb-1" for="edImgAlign">Alignment</label>
        <select id="edImgAlign" class="form-select form-select-sm mb-2">
          <option value="left"${ia === 'left' ? ' selected' : ''}>Left</option>
          <option value="center"${ia === 'center' ? ' selected' : ''}>Centre</option>
          <option value="right"${ia === 'right' ? ' selected' : ''}>Right</option>
        </select>
        <button type="button" class="btn btn-sm btn-outline-primary" id="edReplaceImg">Replace image</button>
      `;
      const li = panel.querySelector('#edImgLabel');
      li.addEventListener('input', () => {
        b.label = li.value;
        scheduleAutosave();
        renderBlockList();
      });
      const syncImgLayout = function () {
        const wRaw = panel.querySelector('#edImgWidth').value.trim();
        const w = wRaw === '' ? 0 : parseInt(wRaw, 10);
        b.imageWidthPx = Number.isFinite(w) ? Math.min(4000, Math.max(0, w)) : 0;
        b.imageAlign = panel.querySelector('#edImgAlign').value;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      panel.querySelector('#edImgWidth').addEventListener('input', syncImgLayout);
      panel.querySelector('#edImgWidth').addEventListener('change', syncImgLayout);
      panel.querySelector('#edImgAlign').addEventListener('change', syncImgLayout);
      panel.querySelector('#edReplaceImg').addEventListener('click', () => pickImageForBlock(b.id));
      wireEditorSectionLayout(panel, b, true, false);
    } else if (b.type === 'edition_pdf') {
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <label class="form-label small mb-1" title="Search the Polyphony catalogue for an edition PDF, or paste any PDF URL in the field below.">Search editions</label>
        <input type="search" class="form-control form-control-sm mb-1" id="edEditionSearch" placeholder="Work title, composer…" autocomplete="off">
        <div id="edEditionResults" class="booklet-edition-results mb-1 d-none list-group list-group-flush"></div>
        <label class="form-label small mb-0" title="Any reachable PDF URL or a path on this site.">PDF URL</label>
        <input type="url" class="form-control form-control-sm mb-1" id="edUrl" value="${escapeAttr(b.url || '')}" placeholder="https://… or site-relative path">
        <label class="form-label small mb-1">From page (1-based)</label>
        <input type="number" class="form-control form-control-sm mb-2" id="edPdfFrom" min="1" value="${escapeAttr(String(b.pdfPageFrom != null ? b.pdfPageFrom : 1))}">
        <label class="form-label small mb-1">To page <span class="text-muted">(empty = through last page)</span></label>
        <input type="number" class="form-control form-control-sm mb-2" id="edPdfTo" min="1" placeholder="e.g. 3" value="${b.pdfPageTo != null && b.pdfPageTo !== '' ? escapeAttr(String(b.pdfPageTo)) : ''}">
        <label class="form-label small mb-1">Section list name <span class="text-muted">(not shown on pages)</span></label>
        <input type="text" class="form-control form-control-sm" id="edTitle" value="${escapeAttr(b.title || '')}" placeholder="Label in the section list">
      `;
      const u = panel.querySelector('#edUrl');
      const pf = panel.querySelector('#edPdfFrom');
      const pt = panel.querySelector('#edPdfTo');
      const t = panel.querySelector('#edTitle');
      const searchInp = panel.querySelector('#edEditionSearch');
      const resultsEl = panel.querySelector('#edEditionResults');

      function applyCatalogueEditionPick(row) {
        b.url = String(row.fileUrl || '').trim();
        b.catalogueSourceUrl = resolvePdfUrl(row.fileUrl);
        b.catalogueEditorName = row.editorName || '';
        b.catalogueGroupTitle = row.groupTitle || '';
        u.value = b.url;
        if (!String(b.title || '').trim()) {
          b.title = (row.groupTitle + ' — ' + row.editorName).slice(0, 120);
          t.value = b.title;
        }
        resultsEl.classList.add('d-none');
        resultsEl.innerHTML = '';
        searchInp.value = '';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      }

      const onChange = () => {
        const trimmed = u.value.trim();
        const resolved = resolvePdfUrl(trimmed);
        const src = b.catalogueSourceUrl ? resolvePdfUrl(b.catalogueSourceUrl) : '';
        if (!b.catalogueSourceUrl || resolved !== src) {
          b.catalogueEditorName = '';
          b.catalogueGroupTitle = '';
          b.catalogueSourceUrl = null;
        }
        b.url = trimmed;
        b.pdfPageFrom = Math.max(1, parseInt(pf.value, 10) || 1);
        const tv = pt.value.trim();
        const toNum = tv === '' ? null : parseInt(tv, 10);
        b.pdfPageTo = toNum != null && !isNaN(toNum) ? toNum : null;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      };
      u.addEventListener('input', onChange);
      pf.addEventListener('input', onChange);
      pt.addEventListener('input', onChange);
      t.addEventListener('input', () => {
        b.title = t.value;
        scheduleAutosave();
        renderBlockList();
      });

      if (searchInp && resultsEl) {
        let searchTimer = null;
        searchInp.addEventListener('input', function () {
          clearTimeout(searchTimer);
          const q = searchInp.value.trim();
          if (q.length < 2) {
            resultsEl.classList.add('d-none');
            resultsEl.innerHTML = '';
            return;
          }
          searchTimer = setTimeout(async function () {
            if (editionSearchAbort) editionSearchAbort.abort();
            editionSearchAbort = new AbortController();
            resultsEl.classList.remove('d-none');
            resultsEl.innerHTML =
              '<div class="list-group-item text-muted small py-2">Searching…</div>';
            try {
              const data = await fetchEditionSearchResults(q, editionSearchAbort.signal);
              if (selectedBlockId !== b.id) return;
              const rows = flattenEditionSearchRows(data);
              resultsEl.innerHTML = '';
              if (!rows.length) {
                resultsEl.innerHTML =
                  '<div class="list-group-item text-muted small py-2">No editions found.</div>';
                return;
              }
              rows.forEach(function (row) {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'list-group-item list-group-item-action text-start py-2';
                const ln1 = document.createElement('div');
                const vo = row.voicing ? ' · ' + row.voicing : '';
                ln1.textContent = row.groupTitle + ' — ' + row.editorName + vo;
                item.appendChild(ln1);
                if (row.metaLine) {
                  const ln2 = document.createElement('div');
                  ln2.className = 'text-muted small mt-1';
                  ln2.textContent = row.metaLine;
                  item.appendChild(ln2);
                }
                item.addEventListener('click', function () {
                  applyCatalogueEditionPick(row);
                });
                resultsEl.appendChild(item);
              });
            } catch (err) {
              if (err.name === 'AbortError') return;
              resultsEl.innerHTML =
                '<div class="list-group-item text-danger small py-2">Search failed.</div>';
            }
          }, 320);
        });
      }
      wireEditorSectionLayout(panel, b, true, false);
    } else if (b.type === 'chant_gabc') {
      const cn = b.chantNeumeSize != null ? b.chantNeumeSize : 23;
      const cg = b.chantGlyphScale != null ? b.chantGlyphScale : 1;
      const chs = b.chantHorizSpacing != null ? b.chantHorizSpacing : 1.0;
      const cvs = b.chantVertSpacing != null ? b.chantVertSpacing : 1.0;
      const clg = b.chantLineGap != null ? b.chantLineGap : 1.0;
      const cd = b.chantDropCapScale != null ? b.chantDropCapScale : 1;
      const cas = b.chantAnnotationSizeAdj != null ? b.chantAnnotationSizeAdj : 0;
      const cay = b.chantAnnotationYAdj != null ? b.chantAnnotationYAdj : 0;
      const csc = String(b.chantStaffColor || '').trim();
      const cscVal = /^#[0-9a-f]{6}$/i.test(csc) ? csc : '#000000';
      const crc = String(b.chantRubricColor || '').trim();
      const crcVal = /^#[0-9a-f]{6}$/i.test(crc) ? crc : '#000000';
      const clang = b.chantLyricLanguage === 'english' ? 'english' : 'latin';
      const chantFontSelection =
        b.chantTextFont && BOOKLET_FONT_STACKS[b.chantTextFont] != null
          ? b.chantTextFont
          : 'body';
      const chantFontOptions = Object.keys(BOOKLET_FONTS).map(function (fontName) {
        return '<option value="' + escapeAttr(fontName) + '"' +
          (chantFontSelection === fontName ? ' selected' : '') + '>' +
          escapeHtml(fontName) + '</option>';
      }).join('');
      const ctSplit = b.chantTranslationLeftPct != null ? b.chantTranslationLeftPct : 60;
      const ctGap = b.chantTranslationGapMm != null ? b.chantTranslationGapMm : 4;
      panel.innerHTML = `
        ${editorLayoutPanelHtml(b, true, false)}
        <label class="form-label small mb-0" for="edGabc" title="Full GABC including the %% header block. For Mass propers, build in Ben’s propers tool (toolbar → Advanced) and paste here.">GABC</label>
        <textarea class="form-control form-control-sm font-monospace mt-1" rows="8" id="edGabc">${escapeHtml(b.gabc || '')}</textarea>
        ${
          b.legacyHash
            ? '<p class="small text-warning mb-0 mt-1" title="Legacy field from an older save format; preview uses pasted GABC only.">Old hash (unused): <code class="small">' +
              escapeHtml(String(b.legacyHash).slice(0, 64)) +
              '</code>…</p>'
            : ''
        }
        <div class="small border rounded px-2 py-1 mt-1 bg-light">
          <div class="mt-1 pb-1">
          <div class="mb-2" style="font-size:0.72rem">
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Lyric size</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantNeumeSize" data-chant-num="chantNeumeSize" min="8" max="40" step="1" value="${cn}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantNeumeSize" data-chant-range min="8" max="40" step="1" value="${cn}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Music scale</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantGlyphScale" data-chant-num="chantGlyphScale" min="0.5" max="3.0" step="0.05" value="${cg}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantGlyphScale" data-chant-range min="0.5" max="3.0" step="0.05" value="${cg}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Horiz. spacing</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantHorizSpacing" data-chant-num="chantHorizSpacing" min="0.5" max="2.0" step="0.05" value="${chs}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantHorizSpacing" data-chant-range min="0.5" max="2.0" step="0.05" value="${chs}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Staff spacing</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantVertSpacing" data-chant-num="chantVertSpacing" min="0.5" max="2.0" step="0.05" value="${cvs}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantVertSpacing" data-chant-range min="0.5" max="2.0" step="0.05" value="${cvs}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Line gap</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantLineGap" data-chant-num="chantLineGap" min="0.0" max="3.0" step="0.05" value="${clg}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantLineGap" data-chant-range min="0.0" max="3.0" step="0.05" value="${clg}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Drop cap scale</span><input type="number" class="form-control form-control-sm text-end me-1 chant-num-box" data-chant-val="chantDropCapScale" data-chant-num="chantDropCapScale" min="0.3" max="2.0" step="0.05" value="${cd}" style="width:3.5rem"><input type="range" class="form-range flex-grow-1" data-chant-num="chantDropCapScale" data-chant-range min="0.3" max="2.0" step="0.05" value="${cd}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Annot. size adj.</span><input type="number" class="form-control form-control-sm ms-auto" style="width:4rem" data-chant-num="chantAnnotationSizeAdj" step="1" value="${cas}"></div>
            <div class="d-flex align-items-center mb-1"><span style="min-width:5.5rem">Annot. vert. pos.</span><input type="number" class="form-control form-control-sm ms-auto" style="width:4rem" data-chant-num="chantAnnotationYAdj" step="1" value="${cay}"></div>
          </div>
          <div class="form-check mb-2">
            <input class="form-check-input" type="checkbox" id="edChantUseDropCap" ${b.chantUseDropCap !== false ? 'checked' : ''}>
            <label class="form-check-label" for="edChantUseDropCap">Drop cap</label>
          </div>
          <label class="form-label mb-0" style="font-size:0.74rem">Lyric language</label>
          <select id="edChantLyricLang" class="form-select form-select-sm mb-2">
            <option value="latin"${clang === 'latin' ? ' selected' : ''}>Latin syllabification</option>
            <option value="english"${clang === 'english' ? ' selected' : ''}>English syllabification</option>
          </select>
          <label class="form-label mb-0" style="font-size:0.74rem">Underlay font</label>
          <select id="edChantTextFont" class="form-select form-select-sm mb-2">
            <option value="body"${chantFontSelection === 'body' ? ' selected' : ''}>Booklet font (inherit)</option>
            ${chantFontOptions}
          </select>
          <label class="form-label mb-0" style="font-size:0.74rem">Staff colour</label>
          <div class="d-flex align-items-center gap-2 mb-1">
            <input type="color" id="edChantStaff" class="form-control form-control-color" value="${escapeAttr(cscVal)}">
            <button type="button" class="btn btn-sm btn-outline-secondary" id="edChantStaffDef">GABC default</button>
          </div>
          <label class="form-label mb-0" style="font-size:0.74rem">Rubric / verse marks</label>
          <div class="d-flex align-items-center gap-2 mb-0">
            <input type="color" id="edChantRubric" class="form-control form-control-color" value="${escapeAttr(crcVal)}">
            <button type="button" class="btn btn-sm btn-outline-secondary" id="edChantRubricDef">Black</button>
          </div>
          </div>
        </div>
        <div class="row g-1 mb-0 mt-2">
          <div class="col"><label class="form-label small mb-0">Translation <span class="text-muted">(one line per chant system; *bold* _italic_; // = line break)</span></label></div>
          <div class="col-auto" style="width:5.5rem"><label class="form-label small mb-0">Font pt</label>
            <input type="number" class="form-control form-control-sm" id="edChantTransSize" step="0.5" value="${b.chantTranslationFontSizePt || 11}"></div>
        </div>
        <textarea class="form-control form-control-sm font-monospace mb-2" rows="4" id="edChantTrans">${escapeHtml(b.chantTranslation || '')}</textarea>
        <div id="chantParallelOpts" class="border rounded p-2 bg-light small">
          <label class="form-label small mb-1">Column split <span class="text-muted">(chant width %)</span></label>
          <input type="range" class="form-range" id="rngChantSplit" min="20" max="80" step="1" value="${ctSplit}">
          <div class="d-flex justify-content-between"><span>20%</span><span id="chantSplitVal">${ctSplit}%</span><span>80%</span></div>
          <div class="form-check mt-2">
            <input class="form-check-input" type="checkbox" id="chkChantBorder" ${b.chantTranslationBorder ? 'checked' : ''}>
            <label class="form-check-label" for="chkChantBorder">Vertical line between columns</label>
          </div>
          <label class="form-label small mb-0 mt-2">Space between columns (mm)</label>
          <input type="number" class="form-control form-control-sm" id="inpChantGap" min="0" max="20" value="${ctGap}">
          <label class="form-label small mb-0 mt-2">Translation vert. align</label>
          <select id="selChantTransVAlign" class="form-select form-select-sm">
            <option value="middle"${(b.chantTranslationVAlign || 'middle') === 'middle' ? ' selected' : ''}>Middle</option>
            <option value="top"${b.chantTranslationVAlign === 'top' ? ' selected' : ''}>Top</option>
            <option value="bottom"${b.chantTranslationVAlign === 'bottom' ? ' selected' : ''}>Bottom</option>
          </select>
          <label class="form-label small mb-0 mt-2">Translation text align</label>
          <select id="selChantTransTextAlign" class="form-select form-select-sm">
            <option value="left"${(b.chantTranslationTextAlign || 'left') === 'left' ? ' selected' : ''}>Left</option>
            <option value="right"${b.chantTranslationTextAlign === 'right' ? ' selected' : ''}>Right</option>
            <option value="justify"${b.chantTranslationTextAlign === 'justify' ? ' selected' : ''}>Justify</option>
          </select>
        </div>
      `;
      const ta = panel.querySelector('#edGabc');
      ta.addEventListener('input', () => {
        b.gabc = ta.value;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      wireEditorSectionLayout(panel, b, true, false);
      var chkUseDropCap = panel.querySelector('#edChantUseDropCap');
      chkUseDropCap?.addEventListener('change', function () {
        b.chantUseDropCap = !!chkUseDropCap.checked;
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelector('#edChantLyricLang')?.addEventListener('change', function () {
        b.chantLyricLanguage =
          panel.querySelector('#edChantLyricLang').value === 'english' ? 'english' : 'latin';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelector('#edChantTextFont')?.addEventListener('change', function () {
        var selectedFont = panel.querySelector('#edChantTextFont').value;
        b.chantTextFont = BOOKLET_FONT_STACKS[selectedFont] != null ? selectedFont : 'body';
        if (b.chantTextFont !== 'body') loadGoogleFont(b.chantTextFont);
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelectorAll('[data-chant-num]').forEach(function (inp) {
        var prop = inp.dataset.chantNum;
        var isRange = inp.hasAttribute('data-chant-range');
        // For range sliders: sync to the number box. For number boxes: sync to the range slider.
        var peer = isRange
          ? panel.querySelector('[data-chant-val="' + prop + '"].chant-num-box')
          : panel.querySelector('input[data-chant-range][data-chant-num="' + prop + '"]');
        var applyValue = function (v) {
          if (!Number.isFinite(v)) return;
          var mn = parseFloat(inp.min), mx = parseFloat(inp.max);
          if (Number.isFinite(mn)) v = Math.max(mn, v);
          if (Number.isFinite(mx)) v = Math.min(mx, v);
          v = Math.round(v / parseFloat(inp.step || '1')) * parseFloat(inp.step || '1');
          v = parseFloat(v.toPrecision(6));
          b[prop] = v;
          inp.value = v;
          if (peer) peer.value = v;
        };
        inp.addEventListener('input', function () {
          applyValue(parseFloat(inp.value));
          scheduleAutosave();
          markLayoutStale();
        });
        inp.addEventListener('change', function () {
          applyValue(parseFloat(inp.value));
          scheduleAutosave();
          markLayoutStale();
          renderBlockList();
        });
      });
      panel.querySelector('#edChantStaff')?.addEventListener('input', () => {
        const cv = panel.querySelector('#edChantStaff').value;
        b.chantStaffColor = /^#[0-9a-f]{6}$/i.test(cv) ? cv : '';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelector('#edChantStaffDef')?.addEventListener('click', () => {
        b.chantStaffColor = '';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelector('#edChantRubric')?.addEventListener('input', () => {
        const cv = panel.querySelector('#edChantRubric').value;
        b.chantRubricColor = /^#[0-9a-f]{6}$/i.test(cv) ? cv : '';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      panel.querySelector('#edChantRubricDef')?.addEventListener('click', () => {
        b.chantRubricColor = '';
        const inp = panel.querySelector('#edChantRubric');
        if (inp) inp.value = '#000000';
        scheduleAutosave();
        markLayoutStale();
        renderBlockList();
      });
      const edChantTrans = panel.querySelector('#edChantTrans');
      if (edChantTrans) {
        edChantTrans.addEventListener('input', () => {
          b.chantTranslation = edChantTrans.value;
          scheduleAutosave();
          markLayoutStale();
          renderBlockList();
        });
        panel.querySelector('#edChantTransSize')?.addEventListener('input', () => {
          var ts = parseFloat(panel.querySelector('#edChantTransSize').value);
          b.chantTranslationFontSizePt = Number.isFinite(ts) ? ts : 11;
          scheduleAutosave();
          markLayoutStale();
          renderBlockList();
        });
        const ctRng = panel.querySelector('#rngChantSplit');
        const ctRv = panel.querySelector('#chantSplitVal');
        const ctChk = panel.querySelector('#chkChantBorder');
        const ctIg = panel.querySelector('#inpChantGap');
        const syncChantParallel = () => {
          b.chantTranslationLeftPct = parseInt(ctRng.value, 10) || 60;
          if (ctRv) ctRv.textContent = b.chantTranslationLeftPct + '%';
          b.chantTranslationBorder = !!ctChk.checked;
          let ggm = parseInt(ctIg.value, 10);
          if (!Number.isFinite(ggm)) {
            ggm = b.chantTranslationGapMm != null ? b.chantTranslationGapMm : 4;
          }
          b.chantTranslationGapMm = Math.min(20, Math.max(0, ggm));
          scheduleAutosave();
          markLayoutStale();
          renderBlockList();
        };
        ctRng.addEventListener('input', syncChantParallel);
        ctChk.addEventListener('change', syncChantParallel);
        ctIg.addEventListener('input', syncChantParallel);
        const ctVA = panel.querySelector('#selChantTransVAlign');
        const ctTA = panel.querySelector('#selChantTransTextAlign');
        const syncTransAlign = () => {
          b.chantTranslationVAlign = ctVA.value || 'middle';
          b.chantTranslationTextAlign = ctTA.value || 'left';
          scheduleAutosave();
          markLayoutStale();
          renderBlockList();
        };
        ctVA.addEventListener('change', syncTransAlign);
        ctTA.addEventListener('change', syncTransAlign);
      }
    } else if (b.type === 'jgabc_propers') {
      panel.innerHTML =
        '<p class="small text-muted">Replace this block with <strong>Chant (paste GABC)</strong> or reload after migration.</p>';
    }
  }

  function addBlock(type, insertIndex) {
    const b = { id: uid(), type };
    if (type === 'rubric') {
      b.text = '';
      b.sectionTitle = '';
      b.sectionSourceRef = '';
      b.rubricColor = '#8b1538';
      b.bodyFontSizePt = 11;
      b.lineHeightPt = 16;
      b.titleFontSizePt = 11;
      b.sourceFontSizePt = 9;
      b.sourceColor = '';
      b.sectionTitleGapMm = 1;
    }
    if (type === 'reading') {
      b.text = '';
      b.translation = '';
      b.parallelLeftPct = 50;
      b.parallelBorder = false;
      b.parallelGapMm = 4;
      b.sectionTitle = '';
      b.sectionSourceRef = '';
      b.bodyFontSizePt = 11;
      b.translationFontSizePt = 11;
      b.lineHeightPt = 16;
      b.titleFontSizePt = 11;
      b.sourceFontSizePt = 9;
      b.sourceColor = '';
      b.sectionTitleGapMm = 1;
      b.dropCapOriginal = false;
      b.dropCapTranslation = false;
      b.dropCapStyle = 'plain';
    }
    if (type === 'image') {
      b.mime = 'image/png';
      b.dataBase64 = '';
      b.label = '';
      b.imageWidthPx = 0;
      b.imageAlign = 'center';
      setTimeout(() => pickImageForBlock(b.id), 0);
    }
    if (type === 'title') {
      b.text = '';
      b.titleFontKey = '';
      b.titleTextColor = '#000000';
      b.titleLineColor = '#adb5bd';
    }
    if (type === 'edition_pdf') {
      b.url = '';
      b.title = '';
      b.catalogueEditorName = '';
      b.catalogueGroupTitle = '';
      b.catalogueSourceUrl = null;
      b.pdfPageFrom = 1;
      b.pdfPageTo = null;
    }
    if (type === 'chant_gabc') {
      b.gabc = '';
      b.chantNeumeSize = 23;
      b.chantGlyphScale = 1.4;
      b.chantStaffColor = '';
      b.chantHorizSpacing = 1.0;
      b.chantVertSpacing = 1.0;
      b.chantLineGap = 1.0;
      b.chantDropCapScale = 1;
      b.chantUseDropCap = true;
      b.chantLyricLanguage = 'latin';
      b.chantTextFont = 'body';
      b.chantRubricColor = '';
      b.chantAnnotationSizeAdj = 0;
      b.chantAnnotationYAdj = 0;
      b.chantTranslation = '';
      b.chantTranslationLeftPct = 60;
      b.chantTranslationGapMm = 4;
      b.chantTranslationBorder = false;
      b.chantTranslationFontSizePt = 11;
      b.chantTranslationVAlign = 'middle';
      b.chantTranslationTextAlign = 'left';
    }
    if (type === 'spacer') {
      b.heightMm = 10;
    }
    if (type === 'page_break') {
      b.suppressPageNumber = false;
      b.excludeFromPageCount = false;
    }
    if (type === 'hr') {
      b.hrLineColor = '#adb5bd';
    }
    if (type === 'abc_notation') {
      b.abcText = '';
      b.abcLabel = '';
      b.abcScale = 0.7;
      b.abcStaffWidth = 100;
      b.abcMinPadding = 0;
      b.abcTimeBased = false;
      b.abcAlign = 'left';
      b.abcSystemGapMm = 2;
      b.abcStaffColor = '';
      b.abcNoteColor = '';
      b.abcShowTitle = false;
      b.abcTextFont = 'body';
      b.sectionTitle = '';
      b.sectionSourceRef = '';
      b.titleFontSizePt = 11;
      b.sourceFontSizePt = 9;
      b.sourceColor = '';
      b.sectionTitleGapMm = 1;
      b.abcTranslation = '';
      b.abcTranslationLeftPct = 60;
      b.abcTranslationGapMm = 4;
      b.abcTranslationBorder = false;
      b.abcTranslationFontSizePt = 11;
      b.abcTranslationVAlign = 'middle';
      b.abcTranslationTextAlign = 'left';
    }
    if (type !== 'page_break' && type !== 'blank_page' && type !== 'spacer' && type !== 'hr') {
      b.hidden = false;
    } else {
      b.hidden = false;
    }
    if (type === 'rubric' || type === 'reading') {
      b.fontScale = DEFAULT_BLOCK_FONT_SCALE;
    }
    if (insertIndex != null && insertIndex >= 0 && insertIndex <= state.blocks.length) {
      state.blocks.splice(insertIndex, 0, b);
    } else {
      state.blocks.push(b);
    }
    selectedBlockId = b.id;
    var edP = document.getElementById('bookletEditorPane');
    if (edP) edP.classList.remove('booklet-pane-editor--collapsed');
    scheduleAutosave();
    renderBlockList();
    renderEditor();
    markLayoutStale();
  }

  function pickImageForBlock(blockId) {
    const b = state.blocks.find((x) => x.id === blockId);
    if (!b || b.type !== 'image') return;
    const input = document.getElementById('fileImagePick');
    input.onchange = () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file || !file.type.startsWith('image/')) return;
      const reader = new FileReader();
      reader.onload = () => {
        const res = reader.result;
        if (typeof res === 'string' && res.startsWith('data:')) {
          const m = res.match(/^data:([^;]+);base64,(.+)$/);
          if (m) {
            b.mime = m[1];
            b.dataBase64 = m[2];
            scheduleAutosave();
            markLayoutStale();
            renderBlockList();
            renderEditor();
          }
        }
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  function duplicateBlock(blockId) {
    var idx = state.blocks.findIndex(function (x) { return x.id === blockId; });
    if (idx < 0) return;
    var clone = JSON.parse(JSON.stringify(state.blocks[idx]));
    clone.id = uid();
    state.blocks.splice(idx + 1, 0, clone);
    selectedBlockId = clone.id;
    scheduleAutosave();
    renderBlockList();
    renderEditor();
    markLayoutStale();
  }

  function removeSelectedBlock() {
    if (!selectedBlockId) return;
    state.blocks = state.blocks.filter((x) => x.id !== selectedBlockId);
    selectedBlockId = null;
    scheduleAutosave();
    renderBlockList();
    renderEditor();
    markLayoutStale();
  }

  async function downloadJson() {
    var json = JSON.stringify(state, null, 2);
    var filename = safeFilenameBase(state.projectTitle, 'liturgy-booklet-project') + '.json';
    if (window.showSaveFilePicker) {
      try {
        var handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{
            description: 'Booklet project',
            accept: { 'application/json': ['.json'] }
          }]
        });
        var writable = await handle.createWritable();
        await writable.write(json);
        await writable.close();
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    var blob = new Blob([json], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function bookletRootCssVarsInline() {
    const cs = getComputedStyle(document.documentElement);
    const names = [
      '--booklet-margin-left-mm',
      '--booklet-margin-right-mm',
      '--booklet-margin-top-mm',
      '--booklet-margin-bottom-mm',
      '--booklet-font-scale',
      '--booklet-body-font',
      '--booklet-page-number-size-pt',
      '--booklet-page-number-color',
      '--booklet-rubric-color',
      '--booklet-liturgical-symbol-color',
      '--booklet-drop-cap-offset',
      '--booklet-list-indent',
      '--booklet-list-position',
      '--booklet-list-item-pad',
    ];
    return names
      .map(function (n) {
        const v = cs.getPropertyValue(n).trim();
        return v ? n + ':' + v + ';' : '';
      })
      .join('');
  }

  /**
   * Full HTML document for headless Chromium. Stylesheet <link> tags (including
   * the self-hosted booklet-fonts.css) are copied into the export so preview
   * and PDF use the same same-origin faces — no Google Fonts / system-font
   * dependency on the dyno.
   */
  function buildBookletServerPdfHtml(pageElements) {
    const origin = window.location.origin;
    const links = [];
    document.querySelectorAll('link[rel="stylesheet"]').forEach(function (l) {
      const href = l.getAttribute('href');
      if (href) {
        links.push(
          '<link rel="stylesheet" href="' + escapeAttr(new URL(href, origin).href) + '">'
        );
      }
    });
    const styles = [];
    document.querySelectorAll('style').forEach(function (s) {
      styles.push('<style>' + s.textContent + '</style>');
    });
    const varBlock = bookletRootCssVarsInline();
    const pdfClipSafety = getSetting('pdfClipSafetyPx', 2);
    const extra =
      '<style>' +
      ':root{' +
      varBlock +
      ';--booklet-pdf-clip-safety:' + pdfClipSafety + 'px' +
      '}' +
      'body.booklet-print-export{background:#fff!important;margin:0!important;padding:0!important;}' +
      '.booklet-print-export .booklet-page{box-shadow:none!important;margin:0 auto!important;' +
      'page-break-after:always;break-after:page;}' +
      '.booklet-print-export .booklet-page:last-child{page-break-after:auto;break-after:auto;}' +
      '</style>';
    const bodies = pageElements
      .map(function (p) {
        return p.outerHTML;
      })
      .join('\n');
    return (
      '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
      '<base href="' +
      escapeAttr(origin + '/') +
      '">' +
      links.join('') +
      styles.join('') +
      extra +
      '</head><body class="booklet-print-export">' +
      bodies +
      '</body></html>'
    );
  }

  function loadJsonFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        const m = migrateProject(parsed);
        if (!m || !Array.isArray(m.blocks)) {
          alert('Invalid or unsupported project file (supported schemas: 1–' + SCHEMA_VERSION + ').');
          return;
        }
        state = m;
        selectedBlockId = null;
        applyCssVars();
        syncControlsFromState();
        scheduleAutosave();
        renderBlockList();
        renderEditor();
        scheduleRenderPreview();
      } catch (e) {
        alert('Could not read project file.');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function printBookletClientSide() {
    const pages = exportPageElements.filter(
      (el) => el && el.isConnected && el.dataset.placeholder !== 'true'
    );
    if (!pages.length) {
      alert('Add content before printing.');
      return;
    }
    const html = buildBookletServerPdfHtml(pages);
    const w = window.open('', '_blank');
    if (!w) {
      alert('Pop-up blocked — please allow pop-ups for this site, then try again.');
      return;
    }
    w.document.open();
    w.document.write(html);
    w.document.close();
    const ready = function () {
      setTimeout(function () {
        w.focus();
        w.print();
      }, 600);
    };
    if (w.document.fonts && w.document.fonts.ready) {
      w.document.fonts.ready.then(ready).catch(ready);
    } else {
      w.addEventListener('load', ready);
    }
  }

  function buildPdfManifestAndHtml(pages) {
    var manifest = [];
    var contentPages = [];
    var puppeteerIdx = 0;
    var pnConfig = getPageNumberConfig();
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i];
      if (p.classList.contains('booklet-page--pdf-full')) {
        var body = p.querySelector('.booklet-page-body');
        var unit = body && body.querySelector('.booklet-pdf-page-unit[data-edition-url]');
        if (unit) {
          // Content pages carry their number in the rendered HTML; edition
          // pages are merged from external PDFs server-side, so the server
          // stamps these numbers with pdf-lib.
          manifest.push({
            type: 'edition',
            url: unit.dataset.editionUrl,
            pdfPage: parseInt(unit.dataset.editionPage, 10) || 1,
            pageNumber: pageNumberFor(i, p, pages),
          });
        } else {
          contentPages.push(p);
          manifest.push({ type: 'content', puppeteerPageIndex: puppeteerIdx++ });
        }
      } else {
        contentPages.push(p);
        manifest.push({ type: 'content', puppeteerPageIndex: puppeteerIdx++ });
      }
    }
    var html = buildBookletServerPdfHtml(contentPages);
    return { html: html, manifest: manifest, pageNumbersPosition: pnConfig.position };
  }

  // Last successful server render, keyed by the exact request payload. If the
  // booklet hasn't changed, the rebuilt payload is byte-identical, so a proof
  // followed by a download (or a repeated download) reuses the PDF instead of
  // rendering it twice.
  var pdfCacheBody = null;
  var pdfCacheBlob = null;

  /**
   * Build the booklet server-side and return the finished PDF as a Blob
   * (null on failure — the user has already been alerted). `btn` gets a
   * spinner while the request is in flight.
   */
  async function requestServerPdf(btn) {
    var pages = exportPageElements.filter(function (el) { return el && el.isConnected && el.dataset.placeholder !== 'true'; });
    if (!pages.length) { alert('Add content before exporting a PDF.'); return null; }
    var oldText = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Building\u2026'; }
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      var mh = buildPdfManifestAndHtml(pages);
      var body = JSON.stringify({
        html: mh.html,
        pageSize: state.settings.pageSize === 'A5' ? 'A5' : 'A4',
        manifest: mh.manifest,
        pageNumbersPosition: mh.pageNumbersPosition,
        pageNumberVMm: getSetting('pageNumberVMm', DEFAULT_PAGE_NUMBER_V_MM),
        pageNumberHMm: getSetting('pageNumberHMm', DEFAULT_PAGE_NUMBER_H_MM),
        pageNumberSizePt: getSetting('pageNumberSizePt', DEFAULT_PAGE_NUMBER_SIZE_PT),
        pageNumberColor: state.settings.pageNumberColor || '#000000',
        title: state.projectTitle || '',
      });
      if (pdfCacheBlob && pdfCacheBody === body) return pdfCacheBlob;
      var r = await fetch('/api/booklet/pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: body,
      });
      if (!r.ok) {
        var msg = 'Server PDF export failed (status ' + r.status + ').';
        try { var j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { /* ignore */ }
        alert(msg);
        return null;
      }
      var blob = await r.blob();
      pdfCacheBody = body;
      pdfCacheBlob = blob;
      return blob;
    } catch (e) {
      console.error(e);
      alert('PDF export failed (network or server error).');
      return null;
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = oldText; }
    }
  }

  function savePdfBlob(blob) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = safeFilenameBase(state.projectTitle, 'liturgy-booklet') + '.pdf';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function downloadPdf() {
    var blob = await requestServerPdf(document.getElementById('btnDownloadPdf'));
    if (blob) savePdfBlob(blob);
  }

  // ---- Server PDF proof view -------------------------------------------
  // The editing preview is rendered by the user's browser; the exported PDF
  // by the server's Chrome. Wrapping can differ by a line, so the proof
  // modal shows the server's actual output before downloading.

  var proofBlobUrl = null;

  async function proofPdf() {
    var blob = await requestServerPdf(document.getElementById('btnProofPdf'));
    if (!blob) return;
    if (proofBlobUrl) URL.revokeObjectURL(proofBlobUrl);
    proofBlobUrl = URL.createObjectURL(blob);
    var frame = document.getElementById('proofPdfFrame');
    if (frame) frame.src = proofBlobUrl;
    var modalEl = document.getElementById('modalProofPdf');
    if (modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).show();
  }

  // ---- Template library ----------------------------------------------

  let tplIsAdmin = false;
  let tplCurrentUserId = null;
  let tplAll = [];            // cached list rows
  let tplCalMonth = new Date().getMonth(); // 0-based

  // House margin sets per page size (from the hand-made booklets), applied
  // when loading a template at a different size than it was saved at.
  const TPL_SIZE_SETTINGS = {
    A5: { pageSize: 'A5', marginTopMm: 10, marginBottomMm: 6, marginLeftMm: 10, marginRightMm: 10 },
    A4: { pageSize: 'A4', marginTopMm: 14, marginBottomMm: 6, marginLeftMm: 14, marginRightMm: 14 },
  };


  function applyTemplateProject(project, name) {
    const m = migrateProject(project);
    if (!m || !Array.isArray(m.blocks)) {
      alert('This template could not be loaded (unsupported format).');
      return;
    }
    state = m;
    if (!state.projectTitle) state.projectTitle = name || '';
    selectedBlockId = null;
    applyCssVars();
    syncControlsFromState();
    scheduleAutosave();
    renderBlockList();
    renderEditor();
    scheduleRenderPreview();
    const titleInput = document.getElementById('inpProjectTitle');
    if (titleInput) titleInput.value = state.projectTitle || '';
  }

  async function loadTemplateList(query) {
    const listEl = document.getElementById('tplList');
    if (!listEl) return;
    listEl.innerHTML = '<div class="text-muted text-center py-3">Loading…</div>';
    try {
      const params = query ? '?q=' + encodeURIComponent(query) : '';
      const r = await fetch('/api/booklet/templates' + params, { credentials: 'include' });
      if (!r.ok) throw new Error('Failed to load templates (' + r.status + ')');
      const data = await r.json();
      tplIsAdmin = !!data.isAdmin;
      tplCurrentUserId = data.currentUserId;
      tplAll = data.templates || [];
      const officialWrap = document.getElementById('tplPubOfficialWrap');
      if (officialWrap) officialWrap.classList.toggle('d-none', !tplIsAdmin);
      const easterWrap = document.getElementById('tplPubEasterWrap');
      if (easterWrap) easterWrap.classList.toggle('d-none', !tplIsAdmin);
      renderTemplateList(tplAll);
    } catch (e) {
      listEl.classList.remove('d-none');
      listEl.innerHTML = '<div class="text-danger text-center py-3">' + escapeHtml(e.message) + '</div>';
    }
  }


  // Simple library: recent templates (or search results), newest first.
  function renderTemplateViews() {
    renderTemplateList(tplAll);
  }

  function badge(text, cls) {
    const el = document.createElement('span');
    el.className = 'badge ' + cls + ' ms-2';
    el.textContent = text;
    return el;
  }

  function buildTemplateRow(t) {
    const row = document.createElement('div');
    row.className = 'list-group-item d-flex justify-content-between align-items-center gap-2';
    const info = document.createElement('div');
    info.className = 'flex-grow-1';
    const nm = document.createElement('div');
    nm.textContent = t.name;
    // Size: whole documents are laid out for one size; cores build at any.
    if (t.buildable) nm.appendChild(badge('A5 · A4', 'text-bg-light border'));
    else if (t.page_size) nm.appendChild(badge(t.page_size, 'text-bg-info'));
    if (t.published === false) nm.appendChild(badge('draft', 'text-bg-warning'));
    info.appendChild(nm);
    const meta = document.createElement('div');
    meta.className = 'text-muted';
    meta.textContent = t.official ? 'Official' : (t.owner_name ? 'by ' + t.owner_name : '');
    if (meta.textContent) info.appendChild(meta);
    row.appendChild(info);

    const btns = document.createElement('div');
    btns.className = 'btn-group btn-group-sm flex-shrink-0';
    if (t.buildable) {
      // Propers core: build at either size.
      ['A5', 'A4'].forEach(function (size) {
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'btn btn-primary';
        loadBtn.textContent = size;
        loadBtn.title = 'Build this template at ' + size;
        loadBtn.addEventListener('click', function () { loadTemplate(t, t.name, size); });
        btns.appendChild(loadBtn);
      });
    } else {
      // Whole document: load as saved, or converted as a starting point
      // for the other size.
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'btn btn-primary';
      loadBtn.textContent = 'Load';
      loadBtn.title = 'Load this template' + (t.page_size ? ' (' + t.page_size + ')' : '');
      loadBtn.addEventListener('click', function () { loadTemplate(t, t.name, null); });
      btns.appendChild(loadBtn);
      if (t.page_size === 'A5' || t.page_size === 'A4') {
        const other = t.page_size === 'A5' ? 'A4' : 'A5';
        const convBtn = document.createElement('button');
        convBtn.type = 'button';
        convBtn.className = 'btn btn-outline-primary';
        convBtn.textContent = 'as ' + other;
        convBtn.title = 'Load converted to ' + other + ' (house margins) as a starting point for the ' + other + ' version';
        convBtn.addEventListener('click', function () { loadTemplate(t, t.name, other); });
        btns.appendChild(convBtn);
      }
    }

    const canEdit = tplIsAdmin || (!t.official && String(t.owner_id) === String(tplCurrentUserId));
    if (tplIsAdmin && t.official) {
      const pubBtn = document.createElement('button');
      pubBtn.type = 'button';
      pubBtn.className = t.published === false ? 'btn btn-outline-success' : 'btn btn-outline-warning';
      pubBtn.title = t.published === false ? 'Publish (make visible to all users)' : 'Unpublish (back to admin-only draft)';
      pubBtn.innerHTML = t.published === false ? '<i class="bi bi-eye"></i>' : '<i class="bi bi-eye-slash"></i>';
      pubBtn.addEventListener('click', function () { setTemplatePublished(t.id, t.published === false); });
      btns.appendChild(pubBtn);
    }
    if (canEdit) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-outline-secondary';
      editBtn.title = 'Edit name, season and calendar placement';
      editBtn.innerHTML = '<i class="bi bi-pencil"></i>';
      editBtn.addEventListener('click', function () { openPublishModal(t); });
      btns.appendChild(editBtn);
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-outline-danger';
      delBtn.title = 'Delete this template';
      delBtn.innerHTML = '<i class="bi bi-trash"></i>';
      delBtn.addEventListener('click', function () { deleteTemplate(t.id, t.name); });
      btns.appendChild(delBtn);
    }
    row.appendChild(btns);
    return row;
  }

  function renderTemplateList(templates) {
    const listEl = document.getElementById('tplList');
    if (!templates.length) {
      listEl.innerHTML = '<div class="text-muted text-center py-3">No templates found.</div>';
      return;
    }
    listEl.innerHTML = '';
    const search = document.getElementById('tplSearch');
    if (!(search && search.value.trim())) {
      const h = document.createElement('div');
      h.className = 'list-group-item bg-light text-muted py-1 small';
      h.textContent = 'Recently saved — search to find more';
      listEl.appendChild(h);
    }
    templates.forEach(function (t) { listEl.appendChild(buildTemplateRow(t)); });
  }


  function applySizeAndLoad(project, name, size, sourceId) {
    // Apply the requested page size; when it differs from the template's
    // saved size, swap in the house margins for the target size too.
    const overrides = TPL_SIZE_SETTINGS[size];
    if (overrides) {
      project.settings = project.settings || {};
      if ((project.settings.pageSize || 'A4') !== size) {
        Object.assign(project.settings, overrides);
      } else {
        project.settings.pageSize = size;
      }
    }
    applyTemplateProject(project, name);
    // Remember provenance so "Publish" can offer updating the original
    // template in place instead of creating a copy.
    if (state) state.sourceTemplateId = sourceId || null;
    bootstrap.Modal.getInstance(document.getElementById('modalTemplateLibrary'))?.hide();
  }

  // Buildable templates (slot-tagged propers cores) go through the
  // mix-and-match options modal; whole documents load directly.
  let buildTarget = null; // { id, name, size }
  let buildOptionsLoaded = false;

  async function ensureBuildOptions() {
    if (buildOptionsLoaded) return;
    const r = await fetch('/api/booklet/templates/build-options', { credentials: 'include' });
    if (!r.ok) throw new Error('Could not load build options');
    const data = await r.json();
    const ky = document.getElementById('buildKyriale');
    ky.innerHTML = '<option value="none">None (spoken / polyphonic setting)</option>' +
      data.kyriale.map(function (k) {
        return '<option value="' + k.id + '"' + (k.id === 8 ? ' selected' : '') + '>' + escapeHtml(k.label) + '</option>';
      }).join('');
    ky.addEventListener('change', function () {
      document.getElementById('buildSettingWrap')?.classList.toggle('d-none', ky.value !== 'none');
    });
    const cr = document.getElementById('buildCredo');
    cr.innerHTML = '<option value="auto" selected>Automatic (when the day calls for it)</option>' +
      '<option value="none">None</option>' +
      data.credo.map(function (c) { return '<option value="' + escapeHtml(c.id) + '">' + escapeHtml(c.label) + '</option>'; }).join('');
    const ma = document.getElementById('buildMarian');
    ma.innerHTML = '<option value="none">None</option>' +
      data.marian.map(function (m) {
        return '<option value="' + escapeHtml(m.id) + '"' + (m.id === 'salve_simple' ? ' selected' : '') + '>' + escapeHtml(m.label) + '</option>';
      }).join('');
    buildOptionsLoaded = true;
  }

  async function openBuildModal(t, size) {
    try {
      await ensureBuildOptions();
      buildTarget = { id: t.id, name: t.name, size };
      document.getElementById('buildModalTitle').textContent = 'Build booklet — ' + t.name + ' (' + size + ')';
      new bootstrap.Modal(document.getElementById('modalBuildTemplate')).show();
    } catch (e) {
      alert(e.message || 'Could not open the builder.');
    }
  }

  async function buildAndLoad() {
    if (!buildTarget) return;
    if (hasUnsavedWork() && !confirm('Loading "' + buildTarget.name + '" will replace your current project. Continue?')) return;
    try {
      const r = await fetch('/api/booklet/templates/' + buildTarget.id + '/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          framework: document.getElementById('buildFramework').checked,
          kyriale: document.getElementById('buildKyriale').value,
          settingName: document.getElementById('buildSettingName')?.value.trim() || '',
          credo: document.getElementById('buildCredo').value,
          readings: document.getElementById('buildReadings').value,
          marian: document.getElementById('buildMarian').value,
          size: buildTarget.size || 'A5',
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Build failed');
      bootstrap.Modal.getInstance(document.getElementById('modalBuildTemplate'))?.hide();
      applySizeAndLoad(data.template.project, data.template.name, buildTarget.size, data.template.id);
    } catch (e) {
      alert(e.message || 'Could not build the booklet.');
    }
  }

  async function loadTemplate(t, name, size) {
    // Back-compat: t may be a bare id or a template row object.
    const row = typeof t === 'object' && t !== null ? t : { id: t, name };
    if (row.buildable) { openBuildModal(row, size); return; }
    if (hasUnsavedWork() && !confirm('Loading "' + row.name + '" will replace your current project. Continue?')) return;
    try {
      const r = await fetch('/api/booklet/templates/' + row.id, { credentials: 'include' });
      if (!r.ok) throw new Error('Failed to load template');
      const data = await r.json();
      applySizeAndLoad(data.template.project || {}, data.template.name, size, data.template.id);
    } catch (e) {
      alert(e.message || 'Could not load template.');
    }
  }

  async function setTemplatePublished(id, publish) {
    try {
      const r = await fetch('/api/booklet/templates/' + id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ published: publish }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Update failed');
      loadTemplateList(document.getElementById('tplSearch')?.value.trim());
    } catch (e) {
      alert(e.message || 'Could not update template.');
    }
  }

  async function overwriteTemplate(id, name) {
    if (!confirm('Overwrite the template "' + name + '" with your current booklet?')) return;
    try {
      const r = await fetch('/api/booklet/templates/' + id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ project: state }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Update failed');
      alert('Template updated.');
    } catch (e) {
      alert(e.message || 'Could not update template.');
    }
  }

  async function deleteTemplate(id, name) {
    if (!confirm('Delete the template "' + name + '"? This cannot be undone.')) return;
    try {
      const r = await fetch('/api/booklet/templates/' + id, { method: 'DELETE', credentials: 'include' });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Delete failed');
      loadTemplateList(document.getElementById('tplSearch')?.value.trim());
    } catch (e) {
      alert(e.message || 'Could not delete template.');
    }
  }

  // When set, the publish modal is editing an existing template's details
  // (name, season, dates…) via PUT instead of publishing the current project.
  let tplEditId = null;
  // Source template of the current project (for save-back in place).

  async function ensureTplIdentity() {
    if (tplCurrentUserId != null) return;
    try {
      const r = await fetch('/api/booklet/templates', { credentials: 'include' });
      if (!r.ok) return;
      const d = await r.json();
      tplIsAdmin = !!d.isAdmin;
      tplCurrentUserId = d.currentUserId;
      tplAll = d.templates || tplAll;
    } catch (e) { /* publish still works without identity */ }
  }

  function readPublishForm() {
    const eoRaw = document.getElementById('tplPubEasterOffset')?.value;
    return {
      name: document.getElementById('tplPubName').value.trim(),
      season: document.getElementById('tplPubSeason').value.trim(),
      description: document.getElementById('tplPubDesc').value.trim(),
      office_type: document.getElementById('tplPubOfficeType')?.value || 'mass',
      feast_month: parseInt(document.getElementById('tplPubFeastMonth')?.value, 10) || null,
      feast_day: parseInt(document.getElementById('tplPubFeastDay')?.value, 10) || null,
      easter_offset: eoRaw === '' || eoRaw == null ? null : parseInt(eoRaw, 10),
    };
  }

  function fillPublishForm(pre) {
    document.getElementById('tplPubName').value = pre ? pre.name : (state.projectTitle || '');
    document.getElementById('tplPubSeason').value = pre ? (pre.season || '') : '';
    document.getElementById('tplPubDesc').value = pre ? (pre.description || '') : '';
    const ot = document.getElementById('tplPubOfficeType');
    if (ot) ot.value = pre ? (pre.office_type || 'mass') : 'mass';
    const fm = document.getElementById('tplPubFeastMonth');
    if (fm) fm.value = pre && pre.feast_month ? String(pre.feast_month) : '';
    const fd = document.getElementById('tplPubFeastDay');
    if (fd) fd.value = pre && pre.feast_day ? String(pre.feast_day) : '';
    const eo = document.getElementById('tplPubEasterOffset');
    if (eo) eo.value = pre && pre.easter_offset != null ? String(pre.easter_offset) : '';
    const official = document.getElementById('tplPubOfficial');
    if (official) official.checked = pre ? !!pre.official : false;
  }

  // Overwritable save targets for the current project: the template it was
  // loaded from plus any siblings on the same feast (e.g. the A5 and A4
  // versions of a Sunday), so a corrected A5 can be converted and saved
  // straight over the A4 sibling.
  let tplSaveTargets = [];
  let tplSaveFeastKey = null;

  const canEditRow = (t) => tplIsAdmin || (!t.official && String(t.owner_id) === String(tplCurrentUserId));

  async function collectSaveTargets() {
    tplSaveTargets = [];
    tplSaveFeastKey = null;
    if (!state.sourceTemplateId) return;
    try {
      const r = await fetch('/api/booklet/templates/' + state.sourceTemplateId, { credentials: 'include' });
      if (!r.ok) return;
      const src = (await r.json()).template;
      if (canEditRow(src)) tplSaveTargets.push(src);
      if (src.feast_key) {
        tplSaveFeastKey = src.feast_key;
        const rl = await fetch('/api/booklet/templates?feast_key=' + encodeURIComponent(src.feast_key), { credentials: 'include' });
        if (rl.ok) {
          const rows = (await rl.json()).templates || [];
          rows.forEach(function (t) {
            if (t.id !== src.id && canEditRow(t)) tplSaveTargets.push(t);
          });
        }
      }
    } catch (e) { /* source gone: publish as new */ }
  }

  function selectedSaveTarget() {
    const sel = document.getElementById('tplPubTarget');
    if (!sel || sel.closest('.d-none') || sel.value === 'new') return null;
    return tplSaveTargets.find(function (t) { return String(t.id) === sel.value; }) || null;
  }

  function refreshSaveTargetUi() {
    const target = selectedSaveTarget();
    const hint = document.getElementById('tplPubTargetHint');
    const curSize = (state.settings && state.settings.pageSize) || '?';
    if (target) {
      const tSize = target.buildable ? null : target.page_size;
      hint.textContent = tSize && tSize !== curSize
        ? '\u26a0 This document is ' + curSize + ' but the selected template is the ' + tSize + ' version.'
        : 'Overwrites \u201c' + target.name + '\u201d in place (calendar placement kept).';
      fillPublishForm(target);
    } else {
      hint.textContent = tplSaveFeastKey
        ? 'Creates a new ' + curSize + ' template on the same feast day.'
        : 'Creates a new template.';
      const src = tplSaveTargets[0];
      if (src) {
        fillPublishForm(src);
        const base = src.name.replace(/\s*\(A[45]\)\s*$/, '');
        document.getElementById('tplPubName').value = base + ' (' + curSize + ')';
      } else {
        fillPublishForm(null);
      }
    }
    document.getElementById('tplPubModalTitle').textContent = target ? 'Save template' : 'Publish as template';
    document.getElementById('tplPubOfficialWrap')?.classList.toggle('d-none', !tplIsAdmin || !!target);
  }

  async function openPublishModal(editTemplate) {
    await ensureTplIdentity();
    tplEditId = editTemplate ? editTemplate.id : null;

    const targetWrap = document.getElementById('tplPubTargetWrap');
    if (editTemplate) {
      targetWrap?.classList.add('d-none');
      document.getElementById('tplPubModalTitle').textContent = 'Edit template details';
      fillPublishForm(editTemplate);
      document.getElementById('tplPubOfficialWrap')?.classList.add('d-none');
    } else {
      await collectSaveTargets();
      const sel = document.getElementById('tplPubTarget');
      if (tplSaveTargets.length) {
        sel.innerHTML = tplSaveTargets.map(function (t) {
          const size = t.buildable ? 'any size' : (t.page_size || 'no size');
          return '<option value="' + t.id + '">Overwrite: ' + escapeHtml(t.name) + ' \u2014 ' + size +
            (t.published === false ? ', draft' : '') + (t.official ? ', official' : '') + '</option>';
        }).join('') + '<option value="new">Save as a new template\u2026</option>';
        // Preselect the same-size version, else the buildable core; if the
        // only targets are laid out for the OTHER size, default to a new
        // template rather than clobbering them.
        const curSize = (state.settings && state.settings.pageSize) || '';
        const match = tplSaveTargets.find(function (t) { return !t.buildable && t.page_size === curSize; })
          || tplSaveTargets.find(function (t) { return t.buildable || !t.page_size; });
        sel.value = match ? String(match.id) : 'new';
        targetWrap?.classList.remove('d-none');
      } else {
        targetWrap?.classList.add('d-none');
      }
      refreshSaveTargetUi();
    }
    new bootstrap.Modal(document.getElementById('modalPublishTemplate')).show();
  }

  async function publishTemplate() {
    const form = readPublishForm();
    if (!form.name) { alert('Give the template a name.'); return; }
    try {
      const isEdit = tplEditId != null; // pencil: details only, no project
      const target = isEdit ? null : selectedSaveTarget();
      // Overwriting a template laid out for a different size is almost
      // certainly a mistake — confirm it.
      const curSize = (state.settings && state.settings.pageSize) || '';
      if (target && !target.buildable && target.page_size && curSize && target.page_size !== curSize) {
        if (!confirm('This document is ' + curSize + ' but "' + target.name + '" is the ' + target.page_size +
          ' version. Overwrite it with the ' + curSize + ' layout anyway?')) return;
      }
      const targetId = isEdit ? tplEditId : (target ? target.id : null);
      const url = targetId != null ? '/api/booklet/templates/' + targetId : '/api/booklet/templates';
      let body;
      if (isEdit) body = form;
      else if (target) body = { ...form, project: state };
      else {
        body = { ...form, official: !!document.getElementById('tplPubOfficial')?.checked, project: state };
        // Keep new versions grouped with their feast day (admin only, server-enforced).
        if (tplSaveFeastKey) body.feast_key = tplSaveFeastKey;
      }
      const r = await fetch(url, {
        method: targetId != null ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || (targetId != null ? 'Update failed' : 'Publish failed'));
      bootstrap.Modal.getInstance(document.getElementById('modalPublishTemplate'))?.hide();
      tplEditId = null;
      // Whatever we saved to becomes the project's source template.
      const savedId = target ? target.id : (data.template && data.template.id);
      if (!isEdit && savedId && state) {
        state.sourceTemplateId = savedId;
        scheduleAutosave();
      }
      loadTemplateList(document.getElementById('tplSearch')?.value.trim());
    } catch (e) {
      alert(e.message || 'Could not save template.');
    }
  }

  function bindTemplateLibrary() {
    const libModalEl = document.getElementById('modalTemplateLibrary');
    if (!libModalEl) return;
    document.getElementById('btnTemplateLibrary')?.addEventListener('click', function () {
      new bootstrap.Modal(libModalEl).show();
      loadTemplateList('');
    });
    let tplSearchTimer = null;
    document.getElementById('tplSearch')?.addEventListener('input', function (e) {
      clearTimeout(tplSearchTimer);
      tplSearchTimer = setTimeout(function () { loadTemplateList(e.target.value.trim()); }, 300);
    });
    document.getElementById('btnPublishTemplate')?.addEventListener('click', function () {
      if (!state.blocks.length) { alert('Add some content before publishing a template.'); return; }
      openPublishModal(null);
    });
    document.getElementById('btnPublishTemplateConfirm')?.addEventListener('click', publishTemplate);
    document.getElementById('btnBuildConfirm')?.addEventListener('click', buildAndLoad);
    document.getElementById('tplPubTarget')?.addEventListener('change', refreshSaveTargetUi);
  }

  function bindUi() {
    bindTemplateLibrary();
    document.getElementById('bookletSidebar')?.addEventListener('click', function (e) {
      const t = e.target.closest('[data-add-type]');
      if (!t) return;
      e.preventDefault();
      addBlock(t.getAttribute('data-add-type'));
    });

    var blockListEl = document.getElementById('blockList');
    if (blockListEl) {
      blockListEl.addEventListener('mousedown', function (e) {
        if (e.target.closest('.booklet-insert-menu')) return;
        var active = document.activeElement;
        if (active && active.getAttribute('contenteditable') === 'true' && !blockListEl.contains(active)) {
          _blockListRenderSuppressed = true;
          active.blur();
          setTimeout(function () {
            _blockListRenderSuppressed = false;
            if (_blockListRenderPending) {
              _blockListRenderPending = false;
              renderBlockList();
            }
          }, 300);
        }
      });
      blockListEl.addEventListener('dragover', function (ev) {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = 'move';
        blockListEl.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(function (d) {
          d.classList.remove('drag-over-top', 'drag-over-bottom');
        });
        blockListEl.querySelectorAll('.booklet-insert-zone.drag-over-zone').forEach(function (d) {
          d.classList.remove('drag-over-zone');
        });

        var zone = ev.target.closest('.booklet-insert-zone');
        if (zone) {
          zone.classList.add('drag-over-zone');
          return;
        }

        var target = ev.target.closest('.block-list-item');
        if (target && !target.classList.contains('dragging')) {
          var row = target.closest('.booklet-block-row');
          if (!row) return;
          var rect = target.getBoundingClientRect();
          var midY = rect.top + rect.height / 2;
          var adjacentZone = ev.clientY < midY ? row.previousElementSibling : row.nextElementSibling;
          if (adjacentZone && adjacentZone.classList.contains('booklet-insert-zone')) {
            adjacentZone.classList.add('drag-over-zone');
          } else if (ev.clientY < midY) {
            target.classList.add('drag-over-top');
          } else {
            target.classList.add('drag-over-bottom');
          }
        }
      });

      blockListEl.addEventListener('drop', function (ev) {
        ev.preventDefault();
        var draggedId = ev.dataTransfer.getData('text/plain');
        if (!draggedId) return;
        var fromIdx = state.blocks.findIndex(function (x) { return x.id === draggedId; });
        if (fromIdx < 0) return;

        var toIdx = -1;
        var zone = ev.target.closest('.booklet-insert-zone');
        if (zone) {
          toIdx = parseInt(zone.dataset.insertIdx, 10);
        } else {
          var target = ev.target.closest('.block-list-item');
          if (!target || target.classList.contains('dragging')) return;
          var row = target.closest('.booklet-block-row');
          if (!row) return;
          var rect = target.getBoundingClientRect();
          var midY = rect.top + rect.height / 2;
          var adjacentZone = ev.clientY < midY ? row.previousElementSibling : row.nextElementSibling;
          if (adjacentZone && adjacentZone.classList.contains('booklet-insert-zone') && adjacentZone.dataset.insertIdx != null) {
            toIdx = parseInt(adjacentZone.dataset.insertIdx, 10);
          } else {
            var targetId = target.dataset.blockId;
            if (!targetId || draggedId === targetId) return;
            toIdx = state.blocks.findIndex(function (x) { return x.id === targetId; });
            if (toIdx < 0) return;
            if (ev.clientY >= midY) toIdx = Math.min(toIdx + 1, state.blocks.length);
          }
        }

        if (isNaN(toIdx) || toIdx < 0) return;
        var moved = state.blocks.splice(fromIdx, 1)[0];
        if (fromIdx < toIdx) toIdx--;
        state.blocks.splice(toIdx, 0, moved);
        scheduleAutosave();
        renderBlockList();
        markLayoutStale();
      });
    }

    document.getElementById('selPageSize')?.addEventListener('change', (e) => {
      state.settings.pageSize = e.target.value;
      scheduleAutosave();
      scheduleRenderPreview();
    });
    document.getElementById('btnGroupPreviewDisplay')?.addEventListener('click', (e) => {
      var btn = e.target.closest('[data-view]');
      if (!btn) return;
      var mode = btn.getAttribute('data-view');
      state.settings.previewDisplay = mode === 'booklet' ? 'booklet' : 'scroll';
      syncControlsFromState();
      scheduleAutosave();
      switchDisplayMode();
    });
    var layoutPanel = document.getElementById('layoutSettingsPanel');
    var layoutBtn = document.getElementById('btnLayoutToggle');
    if (layoutPanel && layoutBtn) {
      layoutPanel.addEventListener('shown.bs.collapse', function() { layoutBtn.classList.add('active'); });
      layoutPanel.addEventListener('hidden.bs.collapse', function() { layoutBtn.classList.remove('active'); });
    }
    document.getElementById('inpProjectTitle')?.addEventListener('input', (e) => {
      state.projectTitle = e.target.value;
      scheduleAutosave();
    });
    document.getElementById('selBookletFont')?.addEventListener('change', (e) => {
      const k = e.target.value.trim();
      state.settings.fontFamilyKey = k || BOOKLET_DEFAULT_FONT;
      applyCssVars();
      scheduleAutosave();
      markLayoutStale();
    });
    
    function bindLayoutSetting(id, key, min, max, fallback) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function () {
        var raw = parseFloat(String(el.value).trim().replace(',', '.'));
        state.settings[key] = Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.round(raw))) : fallback;
        el.value = String(state.settings[key]);
        applyCssVars();
        scheduleAutosave();
        markLayoutStale();
      });
    }
    bindLayoutSetting('inpMarginTop', 'marginTopMm', 4, 50, DEFAULT_BOOKLET_MARGIN_MM);
    bindLayoutSetting('inpMarginBottom', 'marginBottomMm', 4, 50, DEFAULT_BOOKLET_MARGIN_MM);
    bindLayoutSetting('inpMarginLeft', 'marginLeftMm', 4, 50, DEFAULT_BOOKLET_MARGIN_MM);
    bindLayoutSetting('inpMarginRight', 'marginRightMm', 4, 50, DEFAULT_BOOKLET_MARGIN_MM);
    bindLayoutSetting('inpSectionGap', 'sectionGapMm', 0, 40, DEFAULT_SECTION_GAP_AFTER_MM);
    (function () {
      var el = document.getElementById('inpListIndent');
      if (!el) return;
      el.addEventListener('change', function () {
        var raw = parseFloat(String(el.value).trim().replace(',', '.'));
        var n = Number.isFinite(raw) ? Math.min(4, Math.max(0, raw)) : DEFAULT_LIST_INDENT_EM;
        state.settings.listIndentEm = Math.round(n * 20) / 20;
        el.value = String(state.settings.listIndentEm);
        applyCssVars();
        scheduleAutosave();
        markLayoutStale();
      });
    })();
    document.getElementById('selPageNumbers')?.addEventListener('change', function (e) {
      var v = String(e.target.value);
      state.settings.pageNumbers = PAGE_NUMBER_POSITIONS.indexOf(v) >= 0 ? v : 'off';
      scheduleAutosave();
      markLayoutStale();
    });
    document.getElementById('inpPageNumberStart')?.addEventListener('change', function (e) {
      var raw = parseInt(String(e.target.value).trim(), 10);
      state.settings.pageNumberStart = Number.isFinite(raw) ? Math.min(999, Math.max(1, raw)) : 1;
      e.target.value = String(state.settings.pageNumberStart);
      scheduleAutosave();
      markLayoutStale();
    });
    document.getElementById('chkPageNumberSkipFirst')?.addEventListener('change', function (e) {
        state.settings.pageNumberSkipFirst = !!e.target.checked;
        scheduleAutosave();
        markLayoutStale();
    });
    document.getElementById('inpPageNumberSizePt')?.addEventListener('change', function (e) {
      var size = parseBoundedNumber(e.target.value, 6, 24, DEFAULT_PAGE_NUMBER_SIZE_PT);
      state.settings.pageNumberSizePt = Math.round(size * 2) / 2;
      e.target.value = String(state.settings.pageNumberSizePt);
      applyCssVars();
      scheduleAutosave();
      markLayoutStale();
    });
    var bindLayoutColor = function (id, key, fallback) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', function () {
        var value = String(el.value || '');
        state.settings[key] = /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
        applyCssVars();
        scheduleAutosave();
        markLayoutStale();
      });
    };
    bindLayoutColor('inpPageNumberColor', 'pageNumberColor', '#000000');
    bindLayoutColor('inpLiturgicalSymbolColor', 'liturgicalSymbolColor', '#000000');
    document.getElementById('chkAutoHyphenate')?.addEventListener('change', function (e) {
      state.settings.autoHyphenate = !!e.target.checked;
      scheduleAutosave();
      markLayoutStale();
    });
    bindLayoutSetting('inpPageNumberVMm', 'pageNumberVMm', 0, 50, DEFAULT_PAGE_NUMBER_V_MM);
    bindLayoutSetting('inpPageNumberHMm', 'pageNumberHMm', 0, 80, DEFAULT_PAGE_NUMBER_H_MM);
    bindLayoutSetting('inpGapTolerance', 'gapTolerancePx', 0, 20, GAP_FLEX_PX);
    bindLayoutSetting('inpMarginTolerance', 'marginTolerancePx', 0, 30, MARGIN_TOLERANCE_PX);
    bindLayoutSetting('inpOrphanLines', 'minOrphanLines', 1, 10, 3);
    bindLayoutSetting('inpDescClipPx', 'descClipPx', 0, 10, 3);
    bindLayoutSetting('inpAscClipPx', 'ascClipPx', 0, 10, 3);
    bindLayoutSetting('inpPdfClipSafetyPx', 'pdfClipSafetyPx', 0, 10, 2);
    (function() {
      var dcEl = document.getElementById('inpDropCapOffset');
      if (!dcEl) return;
      dcEl.addEventListener('change', function () {
        var raw = parseFloat(String(dcEl.value).trim().replace(',', '.'));
        state.settings.dropCapOffsetEm = Number.isFinite(raw) ? Math.min(0.5, Math.max(-0.2, raw)) : 0.05;
        dcEl.value = String(state.settings.dropCapOffsetEm);
        applyCssVars();
        scheduleAutosave();
        markLayoutStale();
      });
    })();

    
    document.getElementById('btnSaveProject')?.addEventListener('click', downloadJson);
    document.getElementById('btnLoadProject')?.addEventListener('click', () =>
      document.getElementById('fileLoadProject').click()
    );
    document.getElementById('fileLoadProject')?.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) loadJsonFile(f);
    });
    document.getElementById('btnDownloadPdf')?.addEventListener('click', () => downloadPdf());
    document.getElementById('btnProofPdf')?.addEventListener('click', () => proofPdf());
    // The proof was just rendered, so this hits the payload cache in
    // requestServerPdf and saves instantly without a second server render.
    document.getElementById('btnProofDownload')?.addEventListener('click', () => downloadPdf());
    document.getElementById('modalProofPdf')?.addEventListener('hidden.bs.modal', () => {
      var frame = document.getElementById('proofPdfFrame');
      if (frame) frame.src = 'about:blank';
      if (proofBlobUrl) { URL.revokeObjectURL(proofBlobUrl); proofBlobUrl = null; }
    });

    (function bindNewProject() {
      var modalEl = document.getElementById('modalNewProject');
      if (!modalEl) return;
      var modal = new bootstrap.Modal(modalEl);

      document.getElementById('btnNewProject')?.addEventListener('click', function () {
        if (hasUnsavedWork()) {
          modal.show();
        } else {
          resetToNewProject();
        }
      });

      document.getElementById('btnNewProjectDiscard')?.addEventListener('click', function () {
        modal.hide();
        resetToNewProject();
      });

      document.getElementById('btnNewProjectSave')?.addEventListener('click', async function () {
        modal.hide();
        await downloadJson();
        resetToNewProject();
      });
    })();
    document.getElementById('btnRefreshLayout')?.addEventListener('click', () => {
      scheduleRenderPreview();
    });
    document.getElementById('chkAutoRefresh')?.addEventListener('change', function () {
      autoRefresh = !!this.checked;
    });
    document.getElementById('chkDebugLayout')?.addEventListener('change', function () {
      var pp = document.getElementById('previewPages');
      if (pp) {
        if (this.checked) pp.classList.add('booklet-debug');
        else pp.classList.remove('booklet-debug');
      }
    });

    function setupPaneCollapse(collapseId, paneId, collapsedClass, expandSide) {
      var btn = document.getElementById(collapseId);
      var pane = document.getElementById(paneId);
      if (!btn || !pane) return;
      var expandBtn = null;
      btn.addEventListener('click', function () {
        pane.classList.add(collapsedClass);
        if (!expandBtn) {
          expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'booklet-pane-expand-btn';
          expandBtn.title = 'Expand pane';
          expandBtn.innerHTML = expandSide === 'left'
            ? '<i class="bi bi-chevron-bar-right"></i>'
            : '<i class="bi bi-chevron-bar-left"></i>';
          expandBtn.addEventListener('click', function () {
            pane.classList.remove(collapsedClass);
            expandBtn.remove();
            var host = document.querySelector('.booklet-spread-host');
            if (host) setTimeout(function () { scaleBookletSpread(host); }, 100);
          });
        }
        var preview = document.querySelector('.booklet-pane-preview');
        if (expandSide === 'left' && preview) {
          preview.insertBefore(expandBtn, preview.firstChild);
        } else if (preview) {
          preview.appendChild(expandBtn);
        }
        var host = document.querySelector('.booklet-spread-host');
        if (host) setTimeout(function () { scaleBookletSpread(host); }, 100);
      });
    }
    setupPaneCollapse('btnCollapseList', 'bookletSidebar', 'booklet-pane-list--collapsed', 'left');

    var closeEdBtn = document.getElementById('btnCloseEditor');
    var edPane = document.getElementById('bookletEditorPane');
    if (closeEdBtn && edPane) {
      closeEdBtn.addEventListener('click', function () {
        edPane.classList.add('booklet-pane-editor--collapsed');
        selectedBlockId = null;
        renderBlockList();
        var host = document.querySelector('.booklet-spread-host');
        if (host) setTimeout(function () { scaleBookletSpread(host); }, 100);
      });
    }
  }

  async function boot() {
    try {
      const r = await fetch('/api/auth/status', { credentials: 'include' });
      if (r.ok) {
        const data = await r.json();
        sessionIsAdmin = !!(data.authenticated && data.role === 'admin');
      }
    } catch (_) {}

    loadAutosave();
    applyCssVars();
    syncControlsFromState();
    bindUi();
    renderBlockList();
    renderEditor();
    scheduleRenderPreview();
  }

  boot();
})();
