/* Publisher dashboard — reads data/status.json (built by the dashboard workflow) and starts GitHub Actions
   workflows for changes. The GitHub token never leaves this browser: it is kept in localStorage only. */
(() => {
  'use strict';

  // ------------------------------------------------------------------ labels
  const PLATFORM = { facebook: 'فيسبوك', instagram: 'إنستجرام', tiktok: 'تيك توك', youtube: 'يوتيوب', pinterest: 'بنترست' };
  const PLATFORM_ORDER = ['facebook', 'instagram', 'tiktok', 'youtube', 'pinterest'];
  const PLATFORM_COLOR = { facebook: '#d8b888', instagram: '#b0566a', tiktok: '#f5f0e1', youtube: '#8c3344', pinterest: '#7d6a55' };
  const SLOT = { fajr: 'الفجر', maghrib: 'المغرب', third: 'الميعاد التالت', morning: 'الصبح', noon: 'الضهر', afternoon: 'الضهر', evening: 'المسا', night: 'الليل' };
  const SLOT_BY_BRAND = { 'quran_reels_salah/afternoon': 'العصر' };
  const slotLabel = (brand, slot) => SLOT_BY_BRAND[`${brand}/${slot}`] || SLOT[slot] || slot;
  const STREAM = {
    'takwin/main': 'فيديوهات تكوين',
    'kalima_sawaa/short': 'ريلز معاذ (تيليجرام)',
    'kalima_sawaa/own': 'ريلز فولدرك',
    'kalima_sawaa/long': 'الفيديوهات الطويلة',
    'quran_reels/main': 'ريلز الآيات',
    'quran_reels_salah/main': 'ريلز الصلاة على النبي',
  };
  const SHEET_TITLE = {
    takwin: ['أدعية تكوين', 'الدعاء (الكابشن)'],
    quran_reels: ['نصوص ريلز القرآن', 'النص (الكابشن)'],
    quran_reels_salah: ['نصوص الصلاة على النبي', 'النص (الكابشن)'],
  };
  const sheetTitle = (id) => (SHEET_TITLE[id] || [brandName(id) + ' — النصوص', 'النص (الكابشن)']);
  const SLOT_STATUS = { scheduled: ['مستني', ''], in_progress: ['شغال دلوقتي', 'warn'], done: ['تم', 'ok'], partial: ['ناقص', 'warn'], skipped: ['اتخطى', 'bad'] };
  const DSTATUS = { sent: ['اتنشر', 'ok'], manual: ['بإيدك', 'warn'], failed: ['فشل', 'bad'], gave_up: ['فشل', 'bad'], skipped_deadline: ['فات ميعاده', 'bad'], pending: ['مستني', ''], checking: ['بيتأكد', 'warn'] };
  const BAD = new Set(['failed', 'gave_up', 'skipped_deadline']);

  // ------------------------------------------------------------------ small helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') el.setAttribute('style', v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//.test(u) ? u : null);
  const link = (url, text, cls) => (safeUrl(url) ? h('a', { href: url, target: '_blank', rel: 'noopener', class: cls }, text) : h('span', { class: cls }, text));
  const fmt = new Intl.NumberFormat('en-US');
  const n = (x) => (x == null ? '—' : fmt.format(x));
  const pill = (text, tone) => h('span', { class: 'pill ' + (tone || '') }, text);
  const streamLabel = (b, s) => STREAM[`${b}/${s}`] || s;
  const brandName = (id) => (state.data?.brands.find((b) => b.id === id) || {}).name || id;
  const hhmm = (s) => (s ? s.slice(11, 16) : '—');
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  function dayShift(day, delta) {
    const d = new Date(day + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }
  function dayLabel(day) {
    const t = state.data?.today;
    if (day === t) return 'النهارده';
    if (day === dayShift(t, 1)) return 'بكرة';
    if (day === dayShift(t, -1)) return 'امبارح';
    return day.slice(8, 10) + '/' + day.slice(5, 7);
  }
  function ago(iso) {
    if (!iso) return '';
    const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (m < 1) return 'دلوقتي';
    if (m < 60) return `من ${m} دقيقة`;
    const hrs = Math.round(m / 60);
    return hrs < 24 ? `من ${hrs} ساعة` : `من ${Math.round(hrs / 24)} يوم`;
  }
  function toast(text, tone) {
    const t = h('div', { class: 'toast ' + (tone || '') }, text);
    $('#toasts').append(t);
    setTimeout(() => t.remove(), tone === 'bad' ? 9000 : 5000);
  }

  // ------------------------------------------------------------------ state
  const state = {
    data: null,
    tab: 'overview',
    token: store.get('pd_token', ''),
    repo: detectRepo(),
    branch: store.get('pd_branch', ''),
    pendingRows: store.get('pd_pending_rows', {}),   // row -> {caption, title, at}
    runs: [],
    filters: { sheetBrand: '', duaQuery: '', duaShow: 'all', postsBrand: '', postsAttention: false, statsBrand: '' },
  };

  function detectRepo() {
    const saved = store.get('pd_repo', null);
    if (saved && saved.owner && saved.name) return saved;
    const host = location.hostname.match(/^([^.]+)\.github\.io$/i);
    const seg = location.pathname.split('/').filter(Boolean)[0];
    if (host && seg) return { owner: host[1], name: seg };
    return { owner: 'ShadyYasser', name: 'autopost' };
  }

  // ------------------------------------------------------------------ GitHub API
  const API = 'https://api.github.com';
  async function gh(path, opts = {}) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(API + path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (!res.ok && res.status !== 204) {
      let msg = res.status + '';
      try { msg += ': ' + (await res.json()).message; } catch { /* no body */ }
      throw new Error(msg);
    }
    return res.status === 204 ? null : res.json();
  }
  async function defaultBranch() {
    if (state.branch) return state.branch;
    const r = await gh(`/repos/${state.repo.owner}/${state.repo.name}`);
    state.branch = r.default_branch;
    store.set('pd_branch', state.branch);
    return state.branch;
  }
  function needToken() {
    if (state.token) return false;
    toast('محتاج تحط مفتاح GitHub الأول في الإعدادات عشان تتحكم من هنا.', 'bad');
    location.hash = '#settings';
    return true;
  }
  async function dispatch(workflow, inputs, label) {
    if (needToken()) return false;
    try {
      const ref = await defaultBranch();
      await gh(`/repos/${state.repo.owner}/${state.repo.name}/actions/workflows/${workflow}/dispatches`,
        { method: 'POST', body: { ref, inputs } });
      toast('اتبعت: ' + label + ' — هيتنفذ خلال دقيقة أو اتنين.', 'ok');
      setTimeout(pollRuns, 4000);
      return true;
    } catch (e) {
      toast('GitHub رفض الطلب (' + e.message + '). اتأكد إن المفتاح فيه صلاحية Actions: Read and write.', 'bad');
      return false;
    }
  }
  const action = (inputs, label) => dispatch('dashboard-action.yml', inputs, label);

  async function pollRuns() {
    try {
      const r = await gh(`/repos/${state.repo.owner}/${state.repo.name}/actions/runs?per_page=12`);
      state.runs = r.workflow_runs || [];
    } catch { state.runs = []; }
    const active = state.runs.filter((r) => r.status !== 'completed');
    const p = $('#run-pill');
    p.hidden = !active.length;
    p.replaceChildren(h('span', { class: 'dot pulse' }), active.length === 1 ? `شغال: ${active[0].display_title || active[0].name}` : `${active.length} شغالين على GitHub`);
    p.className = 'pill warn';
    p.title = active.map((r) => r.name).join('، ');
    if (state.tab === 'settings') renderSettings();
  }

  // ------------------------------------------------------------------ data
  async function loadData(quiet) {
    try {
      const res = await fetch('data/status.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status);
      const data = await res.json();
      const changed = !state.data || data.generated_utc !== state.data.generated_utc;
      state.data = data;
      cleanPending();
      if (changed) {
        renderAll();
        if (quiet) toast('اتحدثت البيانات ✓', 'ok');
      } else {
        renderUpdated();
      }
    } catch (e) {
      if (!state.data) {
        $('#tab-overview').replaceChildren(h('div', { class: 'glass card notice bad' },
          h('h3', { text: 'البيانات لسه مش موجودة' }),
          h('p', { class: 'muted', text: 'أول تحديث بيتعمل من GitHub Actions (workflow اسمه dashboard). لو لسه مشتغلش، دوس "تحديث" فوق بعد ما تحط المفتاح في الإعدادات.' })));
        $('#updated').textContent = 'مفيش بيانات';
      }
    }
  }
  function cleanPending() {
    const since = Date.parse(state.data.generated_utc);
    for (const [key, p] of Object.entries(state.pendingRows)) {
      const [brand, row] = key.includes(':') ? key.split(':') : ['takwin', key];
      const sheet = (state.data.brands.find((b) => b.id === brand) || {}).sheet;
      const r = sheet && sheet.rows.find((x) => String(x.row) === String(row));
      const matches = r && r.caption === p.caption && r.title === p.title;
      if (matches || since - p.at > 30 * 60000) delete state.pendingRows[key];
    }
    store.set('pd_pending_rows', state.pendingRows);
  }
  const ORDER = ['takwin', 'kalima_sawaa', 'quran_reels', 'quran_reels_salah'];
  const rank = (id) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length);
  const sortedBrands = () => [...(state.data?.brands || [])].sort((a, b) => rank(a.id) - rank(b.id));
  const sheetBrands = () => sortedBrands().filter((b) => b.sheet);
  const sheetBrand = () => {
    const ids = sheetBrands().map((b) => b.id);
    return ids.includes(state.filters.sheetBrand) ? state.filters.sheetBrand : ids[0];
  };
  const currentSheet = () => (sheetBrands().find((b) => b.id === sheetBrand()) || {}).sheet || null;
  // brands that publish to the same Facebook page are one page on the dashboard
  function pages() {
    const out = new Map();
    for (const b of sortedBrands()) {
      if (!out.has(b.page)) out.set(b.page, []);
      out.get(b.page).push(b);
    }
    return [...out.values()].map((brands) => ({ brands, name: brands.map((b) => b.name).sort((a, c) => a.length - c.length)[0] }));
  }
  const pageName = (brandId) => (pages().find((p) => p.brands.some((b) => b.id === brandId)) || {}).name || brandName(brandId);
  const pendKey = (brand, row) => `${brand}:${row}`;

  // ------------------------------------------------------------------ numbers
  function deliveriesIn(from, to, brand) {
    const out = [];
    for (const p of state.data.posts) {
      if (p.date < from || p.date > to || (brand && p.brand !== brand)) continue;
      for (const d of p.deliveries) out.push({ ...d, post: p });
    }
    return out;
  }
  function kpis() {
    const t = state.data.today;
    const w = deliveriesIn(dayShift(t, -6), t);
    const prev = deliveriesIn(dayShift(t, -13), dayShift(t, -7));
    const today = deliveriesIn(t, t);
    const sent = w.filter((d) => d.status === 'sent').length;
    const manual = w.filter((d) => d.status === 'manual').length;
    const bad = w.filter((d) => BAD.has(d.status)).length;
    const done = sent + manual + bad;
    return {
      todaySent: today.filter((d) => d.status === 'sent').length,
      todayAttn: today.filter((d) => d.status === 'manual' || BAD.has(d.status)).length,
      sent7: sent, prev7: prev.filter((d) => d.status === 'sent').length,
      rate: done ? Math.round((sent / done) * 100) : null, manual7: manual, bad7: bad,
    };
  }

  // ------------------------------------------------------------------ rendering
  function renderAll() {
    renderUpdated();
    renderPause();
    renderOverview();
    renderQueue();
    renderDuas();
    renderPosts();
    renderStats();
    renderSettings();
  }
  function renderUpdated() {
    const d = state.data;
    $('#updated').textContent = d ? `آخر تحديث ${ago(d.generated_utc)} · ${hhmm(d.generated_at)}` : '';
  }
  function renderPause() {
    const b = $('#btn-pause');
    if (!state.data) return;
    b.textContent = state.data.paused ? '▶ استئناف النشر' : '⏸ إيقاف النشر';
    b.className = state.data.paused ? 'btn' : 'btn ghost';
  }

  function renderOverview() {
    const d = state.data;
    const k = kpis();
    const nextSlot = d.slots.find((s) => s.status === 'scheduled' || s.status === 'in_progress');
    const hero = h('div', { class: 'glass hero' },
      h('div', {},
        h('h1', {}, 'السلام عليكم 👋'),
        h('p', {}, 'النهارده اتنشر ', h('span', { class: 'num' }, n(k.todaySent)), ' منشور على المنصات',
          k.todayAttn ? [' و', h('span', { class: 'num' }, n(k.todayAttn)), ' محتاجين تدخل منك'] : '', '.',
          nextSlot ? [' الميعاد الجاي: ', h('span', { class: 'num' }, `${pageName(nextSlot.brand)} · ${slotLabel(nextSlot.brand, nextSlot.slot)} ${dayLabel(nextSlot.date)} ${hhmm(nextSlot.time)}`)] : '')),
      d.paused ? pill('⏸ النشر التلقائي موقوف', 'bad') : h('span', { class: 'pill ok' }, h('span', { class: 'dot' }), 'النشر التلقائي شغال'));

    const delta = k.prev7 ? Math.round(((k.sent7 - k.prev7) / k.prev7) * 100) : null;
    const kp = h('div', { class: 'grid kpis' },
      kpi('اتنشر النهارده', n(k.todaySent), 'منشور على كل المنصات'),
      kpi('اتنشر آخر 7 أيام', n(k.sent7), delta == null ? '' : `${delta >= 0 ? '+' : '−'}${Math.abs(delta)}% عن الأسبوع اللي قبله`),
      kpi('نسبة النجاح', k.rate == null ? '—' : k.rate + '%', 'اتنشر لوحده من غير تدخل · 7 أيام'),
      kpi('محتاج تدخل منك', n(k.manual7 + k.bad7), `${n(k.manual7)} بإيدك · ${n(k.bad7)} فشل · 7 أيام`));

    const problems = d.problems.length ? h('div', { class: 'glass card notice bad' },
      h('h3', { text: 'مشاكل في آخر تحديث' }), h('ul', {}, d.problems.map((p) => h('li', { text: p })))) : null;

    const groups = pages().map((pg) => {
      const cards = [];
      for (const b of pg.brands) {
        for (const s of b.streams) cards.push(accountCard(b, s));
        if (b.sheet) cards.push(duaSummaryCard(b));
      }
      return [h('div', { class: 'page-head' }, h('span', { class: 'page-name', text: pg.name }),
        h('span', { class: 'faint', text: pg.brands.length > 1 ? `${pg.brands.length} جداول نشر على نفس الصفحة` : '' })),
        h('div', { class: 'grid accounts' }, cards)];
    });
    $('#tab-overview').replaceChildren(hero, problems || '', kp,
      title('الصفحات وفاضل قد إيه'), ...groups.flat(),
      title('اللي عليه الدور', 'النهارده وبكرة بتوقيت القاهرة'), timeline());
  }
  function kpi(label, value, sub) {
    return h('div', { class: 'glass kpi' }, h('div', { class: 'label', text: label }), h('div', { class: 'value', text: value }), h('div', { class: 'sub', text: sub || '' }));
  }
  function title(text, sub) {
    return h('div', { class: 'section-title' }, h('h2', { text }), sub ? h('span', { class: 'faint', text: sub }) : '');
  }
  function accountCard(b, s) {
    const left = s.left;
    const pct = s.total ? Math.round(((s.total - (left ?? 0)) / s.total) * 100) : 0;
    const low = s.days_left != null && s.days_left < 3;
    const next = s.queue[0];
    return h('div', { class: 'glass acct' },
      h('div', { class: 'acct-head' },
        h('div', {}, h('div', { class: 'acct-brand', text: pageName(b.id) }), h('div', { class: 'acct-name', text: streamLabel(b.id, s.name) })),
        low ? pill('قرب يخلص', 'bad') : pill(`${s.per_day} في اليوم`)),
      h('div', { class: 'big' }, left == null ? '—' : n(left), h('small', {}, 'فيديو فاضل')),
      h('div', { class: 'bar' + (low ? ' low' : '') }, h('i', { style: `width:${pct}%` })),
      h('div', { class: 'spread faint' },
        h('span', {}, s.days_left == null ? '' : `يكفي حوالي ${s.days_left} يوم`),
        h('span', {}, `اتنشر ${n(s.posted_count)} من الفولدر ده`)),
      s.fb_repost_left ? h('div', { class: 'faint' }, `إعادة نشر فيسبوك: فاضل ${n(s.fb_repost_left)} فيديو قديم`) : '',
      h('div', { class: 'chips' }, s.platforms.map((p) => pill(PLATFORM[p] || p))),
      next ? h('div', { class: 'next' }, h('div', { class: 'k', text: 'عليه الدور' }), h('div', { class: 't', text: next.title || next.name })) : h('div', { class: 'next faint', text: 'مفيش فيديوهات في الطابور' }),
      h('div', { class: 'row' },
        next ? h('button', { class: 'btn sm', onclick: () => publishNow(b, s, next) }, '▶ انشر التالي الآن') : '',
        h('a', { class: 'btn ghost sm', href: '#queue' }, 'الطابور كله'),
        link(s.folder, 'فولدر Drive', 'btn ghost sm')));
  }
  function duaSummaryCard(b) {
    const sh = b.sheet;
    const next = sh.rows.find((r) => r.row === sh.next_row);
    return h('div', { class: 'glass acct' },
      h('div', { class: 'acct-head' },
        h('div', {}, h('div', { class: 'acct-brand', text: pageName(b.id) }), h('div', { class: 'acct-name', text: sheetTitle(b.id)[0] })),
        pill('بتتلف بالترتيب')),
      h('div', { class: 'big' }, n(sh.usable), h('small', {}, b.id === 'takwin' ? 'دعاء جاهز' : 'نص جاهز')),
      h('div', { class: 'faint' }, `${n(sh.never_posted)} منهم لسه ما اتنشروش ولا مرة`),
      next ? h('div', { class: 'next' }, h('div', { class: 'k', text: `عليه الدور · صف ${next.row}` }), h('div', { class: 't', text: next.caption })) : '',
      h('div', { class: 'row' }, h('a', { class: 'btn sm', href: '#duas', onclick: () => { state.filters.sheetBrand = b.id; renderDuas(); } }, '✎ عدّل النصوص'), link(sh.url, 'افتح الشيت', 'btn ghost sm')));
  }
  function timeline() {
    const d = state.data;
    if (!d.slots.length) return h('div', { class: 'glass card empty', text: 'مفيش مواعيد متسجلة للنهارده وبكرة لسه.' });
    const box = h('div', { class: 'glass card timeline' });
    let lastDay = null;
    const firstOpen = d.slots.findIndex((s) => s.status === 'scheduled' || s.status === 'in_progress');
    d.slots.forEach((s, i) => {
      if (s.date !== lastDay) { box.append(h('div', { class: 'day-sep', text: dayLabel(s.date) })); lastDay = s.date; }
      const [st, tone] = SLOT_STATUS[s.status] || [s.status, ''];
      const what = h('div', { class: 'what' },
        h('div', { class: 'row' }, h('strong', { text: pageName(s.brand) }), h('span', { class: 'faint', text: '· ' + slotLabel(s.brand, s.slot) })),
        s.videos.map((v) => h('div', { class: 't' }, h('span', { class: 'faint', text: streamLabel(s.brand, v.stream) + ': ' }), v.title)),
        !s.videos.length && s.status === 'scheduled' ? h('div', { class: 'faint', text: 'مفيش فيديو متاح للميعاد ده' }) : '',
        s.caption ? h('div', { class: 'dua', text: `صف ${s.text_row}: ${s.caption}` }) : '',
        s.deliveries.length ? h('div', { class: 'chips', style: 'margin-top:6px' }, s.deliveries.filter((x) => !x.stream.includes('~')).map((x) => {
          const [l, t] = DSTATUS[x.status] || [x.status, ''];
          return safeUrl(x.url) ? h('a', { href: x.url, target: '_blank', rel: 'noopener', class: 'pill ' + t }, `${PLATFORM[x.platform] || x.platform}: ${l}`) : pill(`${PLATFORM[x.platform] || x.platform}: ${l}`, t);
        })) : '');
      box.append(h('div', { class: 'slot' + (i === firstOpen ? ' now' : '') },
        h('div', { class: 'time' }, hhmm(s.time), s.deadline ? h('small', {}, 'آخر ميعاد ' + hhmm(s.deadline)) : ''),
        what, h('div', { class: 'side' }, pill(st, tone))));
    });
    return box;
  }

  // ------------------------------------------------------------------ queue
  function renderQueue() {
    const d = state.data;
    const parts = [];
    for (const b of d.brands) {
      for (const s of b.streams) {
        const head = h('div', { class: 'spread' },
          h('div', {}, h('div', { class: 'acct-brand', text: pageName(b.id) }), h('h2', { text: streamLabel(b.id, s.name) })),
          h('div', { class: 'row' }, pill(`فاضل ${n(s.left)}`, 'gold'), s.days_left != null ? pill(`≈ ${s.days_left} يوم`) : '',
            pill('المواعيد: ' + s.slots.map((x) => slotLabel(b.id, x)).join('، ')), link(s.folder, 'فولدر Drive', 'btn ghost sm')));
        const list = h('div', { class: 'list' }, s.queue.length ? s.queue.map((v, i) => queueItem(b, s, v, i)) : h('div', { class: 'empty', text: 'الطابور فاضي' }));
        const more = s.left > s.queue.length ? h('div', { class: 'faint', text: `و${n(s.left - s.queue.length)} فيديو كمان بعدهم.` }) : '';
        const skipped = s.skipped.length ? h('details', {},
          h('summary', { class: 'faint', text: `فيديوهات متخطية (${s.skipped.length})` }),
          h('div', { class: 'list', style: 'margin-top:8px' }, s.skipped.map((v) => h('div', { class: 'item' },
            h('span', { class: 'n', text: '⏭' }), h('div', { class: 't', text: v.name }),
            h('div', { class: 'acts' }, h('button', { class: 'btn ghost sm', onclick: () => action({ action: 'unskip', video: v.id }, 'إلغاء تخطي ' + v.name) }, '↩ رجّعه للطابور')))))) : '';
        parts.push(h('div', { class: 'glass card', style: 'display:flex;flex-direction:column;gap:14px' }, head, list, more, skipped));
      }
    }
    $('#tab-queue').replaceChildren(title('الطابور', 'الترتيب اللي هينزل بيه كل حساب'), ...parts);
  }
  function queueItem(b, s, v, i) {
    const meta = [v.created ? 'اترفع ' + v.created.replace('T', ' ') : '', v.seconds ? `${v.seconds} ثانية` : '',
      v.checked === true ? '✓ اتفحص' : v.checked === false ? '⏳ لسه ما اتفحصش' : ''].filter(Boolean).join(' · ');
    return h('div', { class: 'item' + (i === 0 ? ' first' : '') },
      h('span', { class: 'n', text: i + 1 }),
      h('div', {}, h('div', { class: 't', text: v.title || v.name }), h('div', { class: 'meta' }, meta), v.title && v.title !== v.name ? h('div', { class: 'meta', text: v.name }) : ''),
      h('div', { class: 'acts' },
        h('button', { class: 'btn sm', onclick: () => publishNow(b, s, v) }, '▶ انشر الآن'),
        h('button', { class: 'btn ghost sm', onclick: () => publishOne(b, s, v) }, '🎯 منصة واحدة'),
        h('button', { class: 'btn ghost sm', onclick: () => confirmDo('تخطي الفيديو ده؟', v.title || v.name, 'تخطي', () => action({ action: 'skip', video: v.id }, 'تخطي ' + (v.title || v.name))) }, '⏭ تخطي'),
        safeUrl(v.link) ? link(v.link, 'شوفه', 'btn ghost sm') : ''));
  }
  function publishNow(b, s, v) {
    const platforms = s.platforms.join(',');
    confirmDo('ينزل دلوقتي على كل المنصات؟', `${b.name} · ${streamLabel(b.id, s.name)}\n${v.title || v.name}\n\nالمنصات: ${s.platforms.map((p) => PLATFORM[p] || p).join('، ')}`, 'انشر الآن',
      () => dispatch('publish.yml', { dry_run: 'false', command: 'test-post', brand: b.id, stream: s.name, platform: platforms, video: v.id }, 'نشر ' + (v.title || v.name)));
  }
  function publishOne(b, s, v) {
    const dlg = $('#dlg');
    dlg.replaceChildren(h('h3', { text: 'انشر على أنهي منصة؟' }), h('p', { class: 'muted', text: v.title || v.name }),
      h('div', { class: 'row' }, s.platforms.map((p) => h('button', { class: 'btn', onclick: () => { dlg.close(); dispatch('publish.yml', { dry_run: 'false', command: 'test-post', brand: b.id, stream: s.name, platform: p, video: v.id }, `نشر على ${PLATFORM[p] || p}`); } }, PLATFORM[p] || p))),
      h('div', { class: 'row', style: 'margin-top:16px' }, h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'إلغاء')));
    dlg.showModal();
  }
  function confirmDo(q, detail, yes, fn) {
    if (needToken()) return;
    const dlg = $('#dlg');
    dlg.replaceChildren(h('h3', { text: q }), h('p', { class: 'muted', style: 'white-space:pre-line', text: detail }),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { dlg.close(); fn(); } }, yes), h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'إلغاء')));
    dlg.showModal();
  }

  // ------------------------------------------------------------------ duas
  function renderDuas() {
    const sh = currentSheet();
    const brand = sheetBrand();
    const box = $('#tab-duas');
    if (!sh) { box.replaceChildren(h('div', { class: 'glass card empty', text: 'شيتات النصوص مش متاحة في آخر تحديث.' })); return; }
    const picker = h('div', { class: 'seg' }, sheetBrands().map((b) => h('button', {
      class: b.id === brand ? 'on' : '', onclick: () => { state.filters.sheetBrand = b.id; renderDuas(); },
    }, sheetTitle(b.id)[0], h('small', {}, ` ${n(b.sheet.rows.length)}`))));
    const q = state.filters.duaQuery.trim();
    const shown = sh.rows.filter((r) => {
      if (state.filters.duaShow === 'never' && r.posted_at) return false;
      if (state.filters.duaShow === 'posted' && !r.posted_at) return false;
      return !q || r.caption.includes(q) || r.title.includes(q) || String(r.row) === q;
    });
    const search = h('input', { type: 'search', placeholder: 'دوّر في النصوص أو رقم الصف…', value: state.filters.duaQuery,
      oninput: (e) => { state.filters.duaQuery = e.target.value; clearTimeout(renderDuas.t); renderDuas.t = setTimeout(() => { renderDuas(); const el = $('#tab-duas input[type=search]'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }, 250); } });
    const show = h('select', { onchange: (e) => { state.filters.duaShow = e.target.value; renderDuas(); }, style: 'max-width:200px' },
      [['all', 'كل الصفوف'], ['never', 'لسه ما اتنشرتش'], ['posted', 'اتنشرت قبل كده']].map(([v, l]) => h('option', { value: v, selected: state.filters.duaShow === v }, l)));
    const bar = h('div', { class: 'glass toolbar' }, search, show,
      h('span', { class: 'faint', text: `${n(shown.length)} من ${n(sh.rows.length)} صف · اللي عليه الدور: صف ${sh.next_row ?? '—'}` }),
      h('span', { style: 'flex:1' }),
      h('button', { class: 'btn', onclick: addDua }, '＋ صف جديد'), link(sh.url, 'افتح الشيت', 'btn ghost'));
    const note = h('p', { class: 'faint', style: 'margin:0 4px' }, 'النصوص بتنزل بالترتيب صف ورا صف، ولما توصل للآخر بتلف من الأول. الحفظ بيكتب في شيت جوجل نفسه عن طريق GitHub، وبياخد دقيقة أو اتنين يبان هنا.');
    const list = h('div', { class: 'list' }, shown.map(duaCard));
    box.replaceChildren(title('النصوص والأدعية', 'كابشن فيسبوك وإنستجرام وتيك توك + عنوان يوتيوب'), picker, bar, note, list);
  }
  function duaCard(r) {
    const sh = currentSheet();
    const brand = sheetBrand();
    const pending = state.pendingRows[pendKey(brand, r.row)];
    const cap = h('textarea', { rows: 3 });
    cap.value = pending ? pending.caption : r.caption;
    const ttl = h('input', { type: 'text', maxlength: 100 });
    ttl.value = pending ? pending.title : r.title;
    const counter = h('div', { class: 'counter' });
    const save = h('button', { class: 'btn sm', disabled: true }, 'حفظ');
    const card = h('div', { class: 'glass dua-card' + (r.row === sh.next_row ? ' is-next' : '') + (pending ? ' pending' : '') });
    const sync = () => {
      counter.textContent = `${ttl.value.length}/100`;
      counter.classList.toggle('over', ttl.value.length > 100);
      const dirty = cap.value !== (pending ? pending.caption : r.caption) || ttl.value !== (pending ? pending.title : r.title);
      card.classList.toggle('dirty', dirty);
      save.disabled = !dirty || !cap.value.trim() || !ttl.value.trim() || ttl.value.length > 100;
    };
    cap.addEventListener('input', sync);
    ttl.addEventListener('input', sync);
    save.addEventListener('click', async () => {
      const ok = await action({ action: 'sheet-update', brand, row: String(r.row), caption: cap.value.trim(), title: ttl.value.trim() }, `${sheetTitle(brand)[0]}: تعديل صف ${r.row}`);
      if (ok) {
        state.pendingRows[pendKey(brand, r.row)] = { caption: cap.value.trim(), title: ttl.value.trim(), at: Date.now() };
        store.set('pd_pending_rows', state.pendingRows);
        renderDuas();
      }
    });
    sync();
    card.append(
      h('div', { class: 'rowno' }, h('b', { text: r.row }), h('span', { text: 'صف' })),
      h('div', { class: 'dua-fields' },
        h('label', { class: 'field' }, sheetTitle(brand)[1], cap),
        h('label', { class: 'field' }, 'العنوان (يوتيوب، أقصى 100 حرف)', ttl, counter),
        h('div', { class: 'dua-foot' },
          h('div', { class: 'row' },
            r.row === sh.next_row ? pill('عليه الدور', 'gold') : '',
            pending ? pill('بيتحفظ…', 'warn') : '',
            r.posted_at ? pill('آخر نشر ' + r.posted_at.replace('T', ' '), 'ok') : pill('لسه ما اتنشرش')),
          save)));
    return card;
  }
  function addDua() {
    if (needToken()) return;
    const dlg = $('#dlg');
    const cap = h('textarea', { rows: 4 });
    const ttl = h('input', { type: 'text', maxlength: 100 });
    const brand = sheetBrand();
    dlg.replaceChildren(h('h3', { text: 'صف جديد · ' + sheetTitle(brand)[0] }), h('p', { class: 'faint', text: 'بيتضاف كصف جديد في آخر الشيت.' }),
      h('div', { class: 'dua-fields' }, h('label', { class: 'field' }, sheetTitle(brand)[1], cap), h('label', { class: 'field' }, 'العنوان (أقصى 100 حرف)', ttl)),
      h('div', { class: 'row', style: 'margin-top:16px' },
        h('button', { class: 'btn', onclick: async () => {
          if (!cap.value.trim() || !ttl.value.trim()) { toast('اكتب النص والعنوان الاتنين.', 'bad'); return; }
          dlg.close();
          await action({ action: 'sheet-add', brand, caption: cap.value.trim(), title: ttl.value.trim() }, `${sheetTitle(brand)[0]}: صف جديد`);
        } }, 'إضافة'),
        h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'إلغاء')));
    dlg.showModal();
  }

  // ------------------------------------------------------------------ posts
  function renderPosts() {
    const d = state.data;
    const f = state.filters;
    const posts = d.posts.filter((p) => (!f.postsBrand || p.brand === f.postsBrand) &&
      (!f.postsAttention || p.deliveries.some((x) => x.status === 'manual' || BAD.has(x.status))));
    const brandSel = h('select', { style: 'max-width:200px', onchange: (e) => { f.postsBrand = e.target.value; renderPosts(); } },
      h('option', { value: '' }, 'كل البراندات'), d.brands.map((b) => h('option', { value: b.id, selected: f.postsBrand === b.id }, b.name)));
    const att = h('label', { class: 'row faint' }, h('input', { type: 'checkbox', checked: f.postsAttention, onchange: (e) => { f.postsAttention = e.target.checked; renderPosts(); } }), 'اللي محتاج تدخل بس');
    const rows = posts.slice(0, 150).map((p) => h('tr', {},
      h('td', { class: 'num' }, (p.when || p.date).replace('T', ' ')),
      h('td', {}, brandName(p.brand)),
      h('td', { class: 'faint' }, p.repost ? 'إعادة نشر فيسبوك' : streamLabel(p.brand, p.stream)),
      h('td', { style: 'min-width:240px' }, p.title),
      h('td', {}, h('div', { class: 'chips' }, p.deliveries.map((x) => {
        const [l, t] = DSTATUS[x.status] || [x.status, ''];
        const label = `${PLATFORM[x.platform] || x.platform}: ${l}`;
        const el = safeUrl(x.url) ? h('a', { href: x.url, target: '_blank', rel: 'noopener', class: 'pill ' + t }, label) : pill(label, t);
        if (x.error) el.title = x.error;
        return el;
      })))));
    $('#tab-posts').replaceChildren(title('المنشورات', 'آخر 30 يوم'),
      h('div', { class: 'glass toolbar' }, brandSel, att, h('span', { class: 'faint', text: `${n(posts.length)} فيديو` })),
      h('div', { class: 'glass card table-wrap' }, posts.length ? h('table', {},
        h('thead', {}, h('tr', {}, ['الوقت', 'البراند', 'النوع', 'العنوان', 'المنصات'].map((x) => h('th', { text: x })))),
        h('tbody', {}, rows)) : h('div', { class: 'empty', text: 'مفيش منشورات بالفلتر ده.' })));
  }

  // ------------------------------------------------------------------ stats
  function renderStats() {
    const d = state.data;
    const f = state.filters;
    const brandSel = h('select', { style: 'max-width:200px', onchange: (e) => { f.statsBrand = e.target.value; renderStats(); } },
      h('option', { value: '' }, 'كل البراندات'), d.brands.map((b) => h('option', { value: b.id, selected: f.statsBrand === b.id }, b.name)));
    const tables = d.brands.filter((b) => !f.statsBrand || b.id === f.statsBrand).map((b) => {
      const t = (d.stats.totals || {})[b.id] || {};
      const plats = PLATFORM_ORDER.filter((p) => t[p]);
      const sum = (k) => plats.reduce((a, p) => a + (t[p][k] || 0), 0);
      return h('div', { class: 'glass card' }, h('h3', { text: b.name + ' · من البداية' }),
        h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, ['المنصة', 'اتنشر', 'بإيدك', 'فشل', 'النجاح'].map((x) => h('th', { text: x })))),
          h('tbody', {}, plats.map((p) => statRow(PLATFORM[p] || p, t[p])), statRow('الإجمالي', { sent: sum('sent'), manual: sum('manual'), failed: sum('failed') }, true)))));
    });
    $('#tab-stats').replaceChildren(title('الإحصائيات'), h('div', { class: 'glass toolbar' }, brandSel),
      h('div', { class: 'glass card' }, h('div', { class: 'spread' }, h('h3', { text: 'النشر اليومي · آخر 30 يوم' }), legend()), chart(f.statsBrand)),
      h('div', { class: 'grid two' }, tables));
  }
  function statRow(label, c, bold) {
    const done = (c.sent || 0) + (c.manual || 0) + (c.failed || 0);
    const rate = done ? Math.round(((c.sent || 0) / done) * 100) : null;
    return h('tr', { style: bold ? 'font-weight:600' : null }, h('td', { text: label }), h('td', { class: 'num', text: n(c.sent || 0) }),
      h('td', { class: 'num', text: n(c.manual || 0) }), h('td', { class: 'num', text: n(c.failed || 0) }),
      h('td', { class: 'num', style: `color:${rate == null ? 'inherit' : rate >= 90 ? 'var(--ok)' : rate >= 70 ? 'var(--warn)' : 'var(--bad)'}`, text: rate == null ? '—' : rate + '%' }));
  }
  function legend() {
    return h('div', { class: 'legend' }, PLATFORM_ORDER.slice(0, 4).map((p) => h('span', {}, h('i', { style: `background:${PLATFORM_COLOR[p]}` }), PLATFORM[p])));
  }
  function chart(brand) {
    const d = state.data;
    const days = [];
    for (let i = 29; i >= 0; i--) days.push(dayShift(d.today, -i));
    const byDay = Object.fromEntries((d.stats.daily || []).map((x) => [x.date, x.counts]));
    const plats = PLATFORM_ORDER.slice(0, 4);
    const rows = days.map((day) => {
      const c = byDay[day] || {};
      const o = { day };
      for (const p of plats) o[p] = Object.entries(c).filter(([k]) => k.endsWith('|' + p) && (!brand || k.startsWith(brand + '|'))).reduce((a, [, v]) => a + v, 0);
      o.total = plats.reduce((a, p) => a + o[p], 0);
      return o;
    });
    const W = 900, H = 260, m = { t: 10, r: 10, b: 28, l: 34 };
    const max = Math.max(4, ...rows.map((r) => r.total));
    const step = Math.ceil(max / 4);
    const top = step * 4;
    const bw = (W - m.l - m.r) / days.length;
    const y = (v) => H - m.b - (v / top) * (H - m.t - m.b);
    const NS = 'http://www.w3.org/2000/svg';
    const s = (tag, a) => { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) el.setAttribute(k, v); return el; };
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'عدد المنشورات اليومي على كل منصة', direction: 'ltr' });
    for (let i = 0; i <= 4; i++) {
      const v = step * i;
      svg.append(s('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), stroke: 'rgba(216,184,136,.12)' }));
      const t = s('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', fill: 'rgba(245,240,225,.5)', 'font-size': 12 });
      t.textContent = v;
      svg.append(t);
    }
    const box = h('div', { class: 'chart' });
    const tip = h('div', { class: 'tip', hidden: true });
    rows.forEach((r, i) => {
      let acc = 0;
      const x = m.l + i * bw + bw * 0.18;
      for (const p of plats) {
        if (!r[p]) continue;
        svg.append(s('rect', { x, width: bw * 0.64, y: y(acc + r[p]), height: Math.max(0, y(acc) - y(acc + r[p])), rx: 2, fill: PLATFORM_COLOR[p], opacity: .92 }));
        acc += r[p];
      }
      if (i % 5 === 0 || i === rows.length - 1) {
        const t = s('text', { x: x + bw * 0.32, y: H - 8, 'text-anchor': 'middle', fill: 'rgba(245,240,225,.5)', 'font-size': 12 });
        t.textContent = r.day.slice(8) + '/' + r.day.slice(5, 7);
        svg.append(t);
      }
      const hit = s('rect', { x: m.l + i * bw, width: bw, y: m.t, height: H - m.t - m.b, fill: 'transparent' });
      hit.addEventListener('pointermove', (e) => {
        tip.replaceChildren(h('div', { style: 'font-weight:600' }, `${dayLabel(r.day)} · ${r.total}`), ...plats.filter((p) => r[p]).map((p) => h('div', {}, `${PLATFORM[p]}: ${r[p]}`)));
        tip.hidden = false;
        const rect = box.getBoundingClientRect();
        tip.style.left = Math.min(Math.max(0, e.clientX - rect.left + 12), rect.width - tip.offsetWidth) + 'px';
        tip.style.top = Math.max(0, e.clientY - rect.top - 50) + 'px';
      });
      hit.addEventListener('pointerleave', () => { tip.hidden = true; });
      svg.append(hit);
    });
    box.append(svg, tip);
    return box;
  }

  // ------------------------------------------------------------------ settings
  function renderSettings() {
    const tok = h('input', { type: 'password', placeholder: 'github_pat_…', value: state.token, autocomplete: 'off' });
    const repo = h('input', { type: 'text', value: `${state.repo.owner}/${state.repo.name}`, style: 'direction:ltr;text-align:left' });
    const runs = state.runs.slice(0, 8).map((r) => h('tr', {},
      h('td', {}, link(r.html_url, r.display_title || r.name)),
      h('td', { class: 'faint' }, r.name),
      h('td', {}, r.status !== 'completed' ? pill('شغال', 'warn') : r.conclusion === 'success' ? pill('نجح', 'ok') : pill(r.conclusion || '—', 'bad')),
      h('td', { class: 'num faint' }, ago(r.created_at))));
    $('#tab-settings').replaceChildren(title('الإعدادات'),
      h('div', { class: 'grid two' },
        h('div', { class: 'glass card', style: 'display:flex;flex-direction:column;gap:12px' },
          h('h3', { text: 'مفتاح GitHub (للتحكم)' }),
          h('p', { class: 'faint', style: 'margin:0' }, 'العرض شغال من غير مفتاح. المفتاح مطلوب بس للأزرار (نشر، تخطي، إيقاف، تعديل الأدعية). بيتحفظ في المتصفح ده بس، ومش بيتبعت لأي مكان غير GitHub.'),
          h('label', { class: 'field' }, 'المفتاح', tok),
          h('label', { class: 'field' }, 'الريبو', repo),
          h('div', { class: 'row' },
            h('button', { class: 'btn', onclick: async () => {
              state.token = tok.value.trim();
              const [o, r] = repo.value.trim().split('/');
              if (o && r) { state.repo = { owner: o, name: r }; store.set('pd_repo', state.repo); }
              state.branch = ''; store.set('pd_branch', '');
              store.set('pd_token', state.token);
              if (!state.token) { toast('اتمسح المفتاح.'); return; }
              try {
                await gh(`/repos/${state.repo.owner}/${state.repo.name}/actions/workflows`);
                await defaultBranch();
                toast('المفتاح شغال ✓', 'ok');
                pollRuns();
              } catch (e) { toast('المفتاح مش شغال: ' + e.message, 'bad'); }
            } }, 'حفظ وتجربة'),
            h('button', { class: 'btn ghost', onclick: () => { state.token = ''; store.set('pd_token', ''); renderSettings(); toast('اتمسح المفتاح من المتصفح ده.'); } }, 'مسح المفتاح'))),
        h('div', { class: 'glass card' },
          h('h3', { text: 'تعمل المفتاح إزاي (مرة واحدة)' }),
          h('ol', { class: 'steps' },
            h('li', {}, 'افتح ', link('https://github.com/settings/personal-access-tokens/new', 'github.com/settings/personal-access-tokens/new')),
            h('li', {}, 'الاسم: ', h('code', {}, 'dashboard'), '، والمدة اللي تريحك (مثلاً سنة).'),
            h('li', {}, 'Repository access ← Only select repositories ← ', h('code', {}, `${state.repo.owner}/${state.repo.name}`)),
            h('li', {}, 'Permissions ← Repository ← ', h('b', {}, 'Actions: Read and write'), ' (ومفيش غيرها).'),
            h('li', {}, 'Generate token، وانسخه هنا ودوس "حفظ وتجربة".')))),
      h('div', { class: 'glass card table-wrap' }, h('div', { class: 'spread' }, h('h3', { text: 'آخر التشغيلات على GitHub' }), link(`https://github.com/${state.repo.owner}/${state.repo.name}/actions`, 'كلها', 'btn ghost sm')),
        runs.length ? h('table', {}, h('tbody', {}, runs)) : h('div', { class: 'empty', text: 'مفيش بيانات تشغيل.' })));
  }

  // ------------------------------------------------------------------ tabs & boot
  function showTab() {
    const want = (location.hash || '#overview').slice(1);
    state.tab = $('#tab-' + want) ? want : 'overview';
    for (const sec of $$('.tab')) sec.hidden = sec.id !== 'tab-' + state.tab;
    for (const a of $$('#tabs a')) a.classList.toggle('active', a.dataset.tab === state.tab);
    window.scrollTo({ top: 0 });
  }
  window.addEventListener('hashchange', showTab);
  $('#btn-refresh').addEventListener('click', () => {
    if (!state.token) { loadData(true); toast('اتجاب آخر نسخة. لتحديث كامل من المصدر حط المفتاح في الإعدادات.'); return; }
    dispatch('dashboard.yml', {}, 'تحديث البيانات');
  });
  $('#btn-pause').addEventListener('click', () => {
    if (!state.data) return;
    const p = state.data.paused;
    confirmDo(p ? 'ترجّع النشر التلقائي؟' : 'توقف النشر التلقائي؟', p ? 'المواعيد هترجع تنشر عادي.' : 'المواعيد مش هتنشر لحد ما ترجّعه. الأزرار اليدوية هتفضل شغالة.', p ? 'استئناف' : 'إيقاف',
      () => action({ action: p ? 'resume' : 'pause' }, p ? 'استئناف النشر' : 'إيقاف النشر'));
  });

  showTab();
  loadData(false);
  pollRuns();
  setInterval(() => { if (!document.hidden) loadData(true); }, 60000);
  setInterval(() => { if (!document.hidden) { pollRuns(); renderUpdated(); } }, 30000);
})();
