/* 客戶頁報價單編輯器：版本存在 NAS Postgres，不寫 localStorage、不塞進 PUT /api/state。 */
(function () {
  'use strict';
  const CATS = ['房務', '餐廳', '制服', '客衣', '其他'];
  const COLS = {index: '項次', name: '品名', spec: '規格', unit: '單位', original: '原價', up: '漲價', diff: '差價', neg: '議價', negdiff: '議價差價', unitPrice: '單價', note: '備註'};
  const PRICE_COLS = ['original', 'up', 'diff', 'neg', 'negdiff'];
  const COL_KEYS = Object.keys(COLS);
  const TEMPLATE_COLUMNS = ['index', 'name', 'unit', 'unitPrice'];
  const OLD_CUSTOMER_DEFAULT = ['index', 'name', 'spec', 'unit', 'unitPrice', 'note'];
  const defaultColumns = (mode) => mode === 'internal'
    ? ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'note']
    : TEMPLATE_COLUMNS.slice();
  const normalizeColumns = (raw, mode) => {
    const chosen = Array.isArray(raw) ? raw.filter((key) => COLS[key]) : [];
    if (!chosen.length) return defaultColumns(mode);
    const ordered = COL_KEYS.filter((key) => chosen.includes(key));
    if (mode !== 'internal' && ordered.length === OLD_CUSTOMER_DEFAULT.length && ordered.every((key, i) => key === OLD_CUSTOMER_DEFAULT[i])) {
      return defaultColumns('customer');
    }
    if (chosen.every((key) => PRICE_COLS.includes(key))) {
      return [...defaultColumns(mode).filter((key) => key !== 'unitPrice' || mode !== 'internal'), ...chosen.filter((key) => !defaultColumns(mode).includes(key))];
    }
    return ordered;
  };
  const usesSplitItemTable = (cols) => cols.length > 0 && cols.every((key) => TEMPLATE_COLUMNS.includes(key));
  const DEFAULT_TERMS = '※報價有效期限：本報價單自報價日起 30天內有效，逾期需重新確認價格。\n※付款相關事宜：1.對帳單於每月5日前送達。\n　　　　　　　　2.次月31日前以匯款或支票付款。\n　　　　　　　　3.支票票期為一個月。\n※洗滌物品未列出者，以雙方議價訂定之。\n※本公司報價皆不含稅。\n※因農曆春節期間（小年夜至初三）因應勞基法。春節期間所有報價單價將調漲 30%。\n※目前有服務五星級飯店：然一、洲際、日航、H2O、承億';
  const termsText = (note) => String(note || '').trim() ? String(note) : DEFAULT_TERMS;
  const FONT_SCALES = {standard: 0.92, large: 1, xlarge: 1.14};
  const TEMPLATE_ITEM_ROWS = 17;
  const slashDate = (ymd) => String(ymd || '').replace(/-/g, '/');
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const today = () => new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
  const round1 = (n) => {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    const sign = x < 0 ? -1 : 1;
    return sign * Math.floor(Math.abs(x) * 10 + 0.5 + 1e-9) / 10;
  };
  const fmt = (n) => {
    const r = round1(n);
    return Math.abs(r - Math.round(r)) < 1e-9 ? String(Math.round(r)) : r.toFixed(1);
  };
  const addDays = (ymd, days) => {
    const [y, m, d] = String(ymd || '').split('-').map(Number);
    if (!y || !m || !d) return '';
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  };
  let ctx = {};
  let quotes = [];
  let current = null;
  let pane = 'edit';
  let dirty = false;
  let previewMode = 'customer';
  let previewZoom = 'fit';
  let fontLevel = 'large';
  let columns = defaultColumns('customer');

  function emptyItem(department) {
    return {name: '', spec: '', unit: '件', price: '', note: '', department: department || '房務', up: '', neg: ''};
  }

  function emptyQuote(orgName, category) {
    const quoteDate = today();
    return {
      id: '',
      category: category || '房務',
      title: (category || '房務') + '報價',
      versionNote: '',
      effectiveDate: '',
      isOfficial: false,
      payload: {
        header: {
          companyName: orgName || '',
          clientTaxId: '',
          quoteDate,
          validUntil: addDays(quoteDate, 30),
          validUntilManual: false,
          quoteNo: '',
          contact: '',
          phone: '',
          email: '',
          preparer: '',
          contactWindow: '黃彥銘',
          contactMobile: '0912-931609',
          note: DEFAULT_TERMS,
          calcMode: 'up',
          pct: 0,
          negPct: 0,
          previewMode: 'customer',
          columns: defaultColumns('customer'),
        },
        sections: [{department: category || '房務', items: [emptyItem(category || '房務')]}],
      },
    };
  }

  function hasExplicitPrice(value) {
    return value !== '' && value != null && Number.isFinite(Number(value));
  }

  function hasExplicitNeg(item) {
    return hasExplicitPrice(item?.neg);
  }

  function hasExplicitUp(item) {
    return hasExplicitPrice(item?.up);
  }

  function calcItem(item, header) {
    const original = round1(Number(item.price) || 0);
    const computedUp = round1(original * (1 + (Number(header.pct) || 0) / 100));
    const hasUp = hasExplicitUp(item);
    const up = hasUp ? round1(Number(item.up)) : computedUp;
    const diff = round1(up - original);
    const hasNeg = hasExplicitNeg(item);
    const neg = hasNeg ? round1(Number(item.neg)) : null;
    const negdiff = hasNeg ? round1(neg - original) : null;
    const unit = header.calcMode === 'original' ? original : (hasNeg ? neg : up);
    return {original, computedUp, up, diff, neg, negdiff, unit, hasUp, hasNeg};
  }

  function upInputValue(item, header) {
    if (hasExplicitUp(item)) return fmt(round1(Number(item.up)));
    if (item.price === '' || item.price == null) return '';
    return fmt(calcItem({...item, up: ''}, header).up);
  }

  function unitPrice(item, header) {
    return calcItem(item, header).unit;
  }

  function collect(root) {
    const g = (name) => root.querySelector('[name="' + name + '"]');
    const header = {
      companyName: g('companyName')?.value || '',
      clientTaxId: g('clientTaxId')?.value || '',
      quoteDate: g('quoteDate')?.value || today(),
      validUntil: g('validUntil')?.value || '',
      validUntilManual: current?.payload?.header?.validUntilManual === true,
      quoteNo: g('quoteNo')?.value || '',
      contact: g('contact')?.value || '',
      phone: g('phone')?.value || '',
      email: g('email')?.value || '',
      preparer: g('preparer')?.value || '',
      contactWindow: g('contactWindow')?.value || '',
      contactMobile: g('contactMobile')?.value || '',
      note: g('headerNote')?.value || '',
      calcMode: g('calcMode')?.value || 'up',
      pct: Number(g('pct')?.value || 0),
      negPct: Number(g('negPct')?.value || 0),
      previewMode,
      columns: columns.slice(),
    };
    const sections = Array.from(root.querySelectorAll('.quotation-section')).map((sec) => {
      const department = sec.querySelector('[name="department"]')?.value || current.category;
      const items = Array.from(sec.querySelectorAll('.quotation-item')).map((row) => ({
        name: row.querySelector('[name="itemName"]')?.value || '',
        spec: row.querySelector('[name="itemSpec"]')?.value || '',
        unit: row.querySelector('[name="itemUnit"]')?.value || '件',
        price: row.querySelector('[name="itemPrice"]')?.value || '',
        note: row.querySelector('[name="itemNote"]')?.value || '',
        up: row.querySelector('[name="itemUp"]')?.dataset.upOverride === '1'
          ? (row.querySelector('[name="itemUp"]')?.value || '')
          : '',
        neg: row.querySelector('[name="itemNeg"]')?.value || '',
        department,
      }));
      return {department, items};
    });
    return {
      category: g('category')?.value || current.category,
      title: g('title')?.value || '',
      versionNote: g('versionNote')?.value || '',
      effectiveDate: g('effectiveDate')?.value || '',
      isOfficial: false,
      payload: {header, sections: sections.length ? sections : [{department: current.category, items: []}]},
    };
  }

  function visibleCols() {
    return normalizeColumns(columns, previewMode);
  }

  function columnChecksHtml() {
    return `<div class="quotation-wide quotation-col-checks" role="group" aria-label="顯示欄位">
      <span>顯示欄位</span>
      ${COL_KEYS.map((key) => `<label><input type="checkbox" data-col="${key}" ${columns.includes(key) ? 'checked' : ''}>${COLS[key]}</label>`).join('')}
    </div>`;
  }

  function columnCell(key, item, header, n) {
    const c = calcItem(item, header);
    if (key === 'index') return String(n);
    if (key === 'name') return esc(item.name);
    if (key === 'spec') return esc(item.spec || '');
    if (key === 'unit') return esc(item.unit || '');
    if (key === 'note') return esc(item.note || '');
    if (key === 'unitPrice') return fmt(c.unit);
    if ((key === 'neg' || key === 'negdiff') && !c.hasNeg) return '';
    return fmt(c[key]);
  }

  function classifyOfficial(list, day) {
    const official = (list || []).filter((q) => q.isOfficial && q.effectiveDate);
    const byCategory = {};
    official.forEach((q) => { (byCategory[q.category] ||= []).push(q); });
    const statusById = {};
    const active = [];
    const scheduled = [];
    const historical = [];
    Object.values(byCategory).forEach((group) => {
      const current = group.filter((q) => q.effectiveDate <= day).sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)))[0] || null;
      group.forEach((q) => {
        let status = 'historical';
        if (q.effectiveDate > day) status = 'scheduled';
        else if (current && q.id === current.id) status = 'active';
        statusById[q.id] = status;
        if (status === 'active') active.push(q);
        else if (status === 'scheduled') scheduled.push(q);
        else historical.push(q);
      });
    });
    return {statusById, active, scheduled, historical};
  }

  function officialBadge(quote, status) {
    if (!quote?.isOfficial) return '';
    if (status === 'scheduled') return `<span class="quotation-badge quotation-badge-scheduled">已排程正式 · 預計 ${esc(quote.effectiveDate)} 生效</span>`;
    if (status === 'historical') return '<span class="quotation-badge quotation-badge-historical">歷史正式</span>';
    return '<span class="quotation-badge">目前正式報價</span>';
  }

  function officialHeaderText(list, day) {
    const classified = classifyOfficial(list, day);
    const active = classified.active.map((q) => q.category + (q.effectiveDate ? '（' + q.effectiveDate + '）' : '')).join('、') || '尚無';
    const scheduled = classified.scheduled.map((q) => q.category + '（' + q.effectiveDate + ' 生效）').join('、');
    return scheduled ? `目前正式報價：${active}。已排程正式報價：${scheduled}` : `目前正式報價：${active}`;
  }

  function namedItems(quote) {
    const out = [];
    for (const sec of quote.payload?.sections || []) {
      for (const item of sec.items || []) {
        if (item?.name) out.push(item);
      }
    }
    return out;
  }

  function customerItemCells(item, header, n) {
    if (!item) return '<td class="idx"></td><td></td><td></td><td></td>';
    return `<td class="idx">${n}</td><td>${esc(item.name)}</td><td>${esc(item.unit || '')}</td><td>${fmt(calcItem(item, header).unit)}</td>`;
  }

  function customerItemsHtml(quote) {
    const header = quote.payload.header || {};
    const items = namedItems(quote);
    const rows = Math.max(TEMPLATE_ITEM_ROWS, Math.ceil(items.length / 2) || TEMPLATE_ITEM_ROWS);
    let body = '';
    for (let i = 0; i < rows; i += 1) {
      body += `<tr>${customerItemCells(items[i], header, i + 1)}${customerItemCells(items[i + rows], header, i + 1 + rows)}</tr>`;
    }
    return `<table class="qtable q-items"><thead><tr>
      <th>項次</th><th>品名 / 服務項目</th><th>單位</th><th>單價 (NTD)</th>
      <th>項次</th><th>品名 / 服務項目</th><th>單位</th><th>單價 (NTD)</th>
    </tr></thead><tbody>${body}</tbody></table>`;
  }

  function sheetColLabel(key) {
    if (key === 'name') return '品名 / 服務項目';
    if (key === 'unitPrice') return '單價 (NTD)';
    return COLS[key] || key;
  }

  function singleItemsHtml(quote) {
    const header = quote.payload.header || {};
    const cols = visibleCols();
    const items = namedItems(quote);
    const rows = Math.max(TEMPLATE_ITEM_ROWS, items.length || TEMPLATE_ITEM_ROWS);
    const head = cols.map((key) => `<th>${sheetColLabel(key)}</th>`).join('');
    let body = '';
    for (let i = 0; i < rows; i += 1) {
      const item = items[i];
      body += item
        ? `<tr>${cols.map((key) => `<td>${columnCell(key, item, header, i + 1)}</td>`).join('')}</tr>`
        : `<tr>${cols.map(() => '<td></td>').join('')}</tr>`;
    }
    return `<table class="qtable q-items-single"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }

  function paperHtml(quote) {
    const header = quote.payload.header || {};
    const assets = window.QuotationAssets || {};
    const cols = visibleCols();
    const split = usesSplitItemTable(cols);
    const wide = !split && (cols.length > 6 || cols.some((key) => PRICE_COLS.includes(key)));
    const items = namedItems(quote);
    const overflow = split ? items.length > TEMPLATE_ITEM_ROWS * 2 : items.length > TEMPLATE_ITEM_ROWS;
    const body = split ? customerItemsHtml(quote) : singleItemsHtml(quote);
    return `<article class="q-sheet q-paper${wide ? ' internal' : ''}${split ? ' customer' : ' internal-review'}" id="quotation-paper">
      <div class="q-sheet-main">
      <div class="q-header">
        <div class="q-brand">${assets.logo ? `<img class="logo" alt="百麒國際股份有限公司" src="${assets.logo}">` : ''}</div>
        <div class="q-meta">
          <div>統一編號：96842769  ｜  電話：(07) 375-6936  ｜  傳真：(07) 375-5809</div>
          <div>公司地址：高雄市仁武區八德西路81巷63號  ｜  Email：h073756936@gmail.com</div>
        </div>
      </div>
      <div class="q-title-bar"><div class="zh">報 價 單</div><div class="en">QUOTATION</div></div>
      <div class="q-info">
        <table>
          <caption>客戶資料  CLIENT INFORMATION</caption>
          <tr><th>客戶名稱</th><td>${esc(header.companyName)}</td></tr>
          <tr><th>統一編號</th><td>${esc(header.clientTaxId)}</td></tr>
          <tr><th>聯 絡 人</th><td>${esc(header.contact)}</td></tr>
          <tr><th>聯絡電話</th><td>${esc(header.phone)}</td></tr>
          <tr><th>電子信箱</th><td>${esc(header.email)}</td></tr>
        </table>
        <table>
          <caption>報價資訊  QUOTE DETAILS</caption>
          <tr><th>製表人</th><td>${esc(header.preparer)}</td></tr>
          <tr><th>報價日期</th><td>${esc(slashDate(header.quoteDate))}</td></tr>
          <tr><th>有效期限</th><td>${esc(slashDate(header.validUntil || quote.effectiveDate || ''))}</td></tr>
          <tr><th>聯絡窗口</th><td>${esc(header.contactWindow)}</td></tr>
          <tr><th>聯絡手機</th><td>${esc(header.contactMobile)}</td></tr>
        </table>
      </div>
      ${body}
      ${overflow ? '<div class="q-overflow-note">品項超過一頁格數，請先預覽再列印，避免跨頁。</div>' : ''}
      ${split ? '' : `<div class="q-sum">共 ${items.length} 項 · 報價皆不含稅${cols.some((key) => PRICE_COLS.includes(key)) ? ' · 差價＝漲價－原價' : ''}</div>`}
      <div class="q-terms-block">
        <div class="q-terms-head">交易條款與備註  TERMS &amp; CONDITIONS</div>
        <div class="q-terms"><div class="q-terms-text">${esc(termsText(header.note))}</div>${assets.qr ? `<img alt="聯絡 QR" src="${assets.qr}">` : ''}</div>
      </div>
      </div>
      <div class="q-signs">
        <div class="q-sign">
          <div class="q-sign-head">客戶確認回簽  CLIENT APPROVAL</div>
          <div class="q-sign-body"><div class="q-sign-line">授權簽名 / 公司大小章：_______________________</div></div>
          <div class="q-sign-foot left">確認日期：　　　　年　　　月　　　日</div>
        </div>
        <div class="q-sign">
          <div class="q-sign-head">報價單位簽章  ISSUED BY</div>
          <div class="q-sign-body"><div class="q-sign-line">業務經辦 / 主管核准：_______________________</div></div>
          <div class="q-sign-foot center">公司印鑑 / 報價專用章</div>
        </div>
      </div>
    </article>`;
  }

  function editorHtml(quote) {
    const h = quote.payload.header || {};
    const sections = quote.payload.sections || [];
    return `<div class="quotation-editor">
      <div class="quotation-grid">
        <label>部門分類<select name="category">${CATS.map((c) => `<option${c === quote.category ? ' selected' : ''}>${esc(c)}</option>`).join('')}<option value="__custom__">自行輸入</option></select></label>
        <label>自訂分類<input name="customCategory" value="${CATS.includes(quote.category) ? '' : esc(quote.category)}" placeholder="例如 宴會"></label>
        <label>標題<input name="title" value="${esc(quote.title)}"></label>
        <label>版本說明<input name="versionNote" value="${esc(quote.versionNote)}" placeholder="必填，例如 2026 春季調價"></label>
        <label>啟用日（合約有效日期）<input name="effectiveDate" type="date" value="${esc(quote.effectiveDate || '')}"></label>
        <label>客戶名稱<input name="companyName" value="${esc(h.companyName)}"></label>
        <label>統一編號<input name="clientTaxId" value="${esc(h.clientTaxId || '')}"></label>
        <label>報價日期<input name="quoteDate" type="date" value="${esc(h.quoteDate || today())}"></label>
        <label>有效期限<input name="validUntil" type="date" value="${esc(h.validUntil || '')}"></label>
        <div class="quotation-wide quotation-inline-actions"><button type="button" data-recalc-date>依報價日重算有效期限（+30 天）</button></div>
        <label>聯絡人<input name="contact" value="${esc(h.contact || '')}"></label>
        <label>電話<input name="phone" value="${esc(h.phone || '')}"></label>
        <label>Email<input name="email" value="${esc(h.email || '')}"></label>
        <label>製表人<input name="preparer" value="${esc(h.preparer || '')}"></label>
        <label>聯絡窗口<input name="contactWindow" value="${esc(h.contactWindow || '黃彥銘')}"></label>
        <label>聯絡手機<input name="contactMobile" value="${esc(h.contactMobile || '0912-931609')}"></label>
        <label>計價方式<select name="calcMode"><option value="original"${h.calcMode === 'original' ? ' selected' : ''}>原價</option><option value="up"${h.calcMode === 'up' ? ' selected' : ''}>漲價</option><option value="neg"${h.calcMode === 'neg' ? ' selected' : ''}>議價</option></select></label>
        <label>漲幅 %<input name="pct" type="number" step="0.1" value="${esc(h.pct ?? 0)}"></label>
        <div class="quotation-wide quotation-presets">
          <button type="button" data-pct="5"${Number(h.pct) === 5 ? ' class="on"' : ''}>+5%</button>
          <button type="button" data-pct="10"${Number(h.pct) === 10 ? ' class="on"' : ''}>+10%</button>
          <button type="button" data-pct="15"${Number(h.pct) === 15 ? ' class="on"' : ''}>+15%</button>
          <button type="button" data-pct="20"${Number(h.pct) === 20 ? ' class="on"' : ''}>+20%</button>
          <button type="button" data-pct="0"${Number(h.pct) === 0 ? ' class="on"' : ''}>重設 0%</button>
        </div>
        <label>議價幅度 %（以原價為基準）<input name="negPct" type="number" step="0.1" value="${esc(h.negPct ?? 0)}"></label>
        <div class="quotation-wide quotation-inline-actions">
          <button type="button" data-reset-up>漲價改回依漲幅計算</button>
          <button type="button" data-fill-neg>套用議價幅度至全部品項</button>
          <button type="button" data-clear-neg>清空議價</button>
        </div>
        <p class="quotation-note quotation-wide">按漲幅後，漲價＝原價 ×（1＋漲幅％），四捨五入至小數點後一位，可再逐項改漲價（例如 23.1 改成 23）。調整漲幅會依新漲幅重算全部漲價。議價留給客人填寫，請保持空白。差價＝漲價－原價；有填議價時，議價差價＝議價－原價。</p>
        ${columnChecksHtml()}
        <label class="quotation-wide">交易條款與備註<textarea name="headerNote" rows="8">${esc(termsText(h.note))}</textarea></label>
        <div class="quotation-wide quotation-inline-actions"><button type="button" data-apply-terms>套用公版條款</button></div>
        <input type="hidden" name="quoteNo" value="${esc(h.quoteNo || '')}">
      </div>
      ${sections.map((sec, si) => `<div class="quotation-section" data-section="${si}">
        <label>部門／分類<input name="department" value="${esc(sec.department)}"></label>
        ${(sec.items || []).map((item, ii) => {
          const c = calcItem(item, h);
          return `<div class="quotation-item" data-item="${ii}">
          <label>品項<input name="itemName" value="${esc(item.name)}"></label>
          <label>規格／尺寸<input name="itemSpec" value="${esc(item.spec || '')}"></label>
          <label>單位<input name="itemUnit" value="${esc(item.unit || '件')}"></label>
          <label>原價<input name="itemPrice" type="number" step="0.1" value="${esc(item.price ?? '')}"></label>
          <label>漲價<input name="itemUp" type="number" step="0.1" value="${esc(upInputValue(item, h))}" data-up-override="${c.hasUp ? '1' : ''}" placeholder="${fmt(c.computedUp)}"></label>
          <label>議價<input name="itemNeg" type="number" step="0.1" value="${esc(item.neg ?? '')}" placeholder="客人填"></label>
          <label>備註<input name="itemNote" value="${esc(item.note || '')}"></label>
          <div class="quotation-item-live"><span>漲價 ${fmt(c.up)}</span><span>差價 ${fmt(c.diff)}</span><span>議價差價 ${c.hasNeg ? fmt(c.negdiff) : '—'}</span><span>最終單價 ${fmt(c.unit)}</span></div>
          <div class="quotation-item-moves">
            <button type="button" data-move-item="up" title="上移">↑</button>
            <button type="button" data-move-item="down" title="下移">↓</button>
            <button type="button" data-del-item title="刪除">×</button>
          </div>
        </div>`;
        }).join('')}
        <button type="button" data-add-item>＋ 品項</button>
      </div>`).join('')}
      <div class="quotation-actions">
        <button type="button" data-add-section>＋ 部門</button>
        <button type="button" class="primary" data-save>儲存版本</button>
        <button type="button" data-dup ${quote.id ? '' : 'disabled'}>複製成新版本</button>
        <button type="button" data-official ${quote.id ? '' : 'disabled'}>確認正式報價</button>
        <button type="button" data-pdf>匯出 PDF</button>
        <button type="button" data-xlsx>匯出 Excel</button>
        <button type="button" data-png>下載圖片 (PNG)</button>
        <button type="button" data-print>列印</button>
        <button type="button" data-export-json>匯出 JSON 備份</button>
        <button type="button" data-import-json>匯入 JSON</button>
        <input type="file" accept=".json,application/json" data-json-file hidden>
      </div>
      <p class="quotation-note">確認正式報價後會依價格總表名稱自動寫入（只追加、不改舊列）。可再開差異比對查看對到的飯店／部門／品項。同一客戶可同時保留房務、餐廳、制服等多份正式報價；同一部門也可依不同啟用日並存，時間到自動切換。</p>
      ${quote.appliedAt ? `<p class="quotation-note">上次寫入 ${esc(String(quote.appliedAt).replace('T', ' ').slice(0, 19))}：${esc(quote.appliedSummary?.sheet?.error || quote.appliedSummary?.sheetError || ((quote.appliedSummary?.ambiguous || []).length ? '有名稱不明確，部分未寫入' : (quote.appliedSummary?.ok === false ? '價格總表沒有寫入' : '已寫入價格總表')))}</p>` : ''}
      <div class="quotation-actions"><button type="button" data-preview-diff ${quote.id ? '' : 'disabled'}>查看寫入差異</button></div>
    </div>`;
  }

  function previewToolsHtml() {
    return `<div class="quotation-zoom-bar" role="toolbar" aria-label="預覽縮放">
      <span>縮放</span>
      <button type="button" data-zoom="fit" class="${previewZoom === 'fit' ? 'on' : ''}">適合寬度</button>
      <button type="button" data-zoom="0.8" class="${previewZoom === '0.8' ? 'on' : ''}">80%</button>
      <button type="button" data-zoom="1" class="${previewZoom === '1' ? 'on' : ''}">100%</button>
      <button type="button" data-zoom="1.2" class="${previewZoom === '1.2' ? 'on' : ''}">120%</button>
      <span>字體</span>
      <button type="button" data-font="standard" class="${fontLevel === 'standard' ? 'on' : ''}">標準</button>
      <button type="button" data-font="large" class="${fontLevel === 'large' ? 'on' : ''}">大</button>
      <button type="button" data-font="xlarge" class="${fontLevel === 'xlarge' ? 'on' : ''}">特大</button>
    </div>
    ${!usesSplitItemTable(visibleCols()) && visibleCols().length > 6 ? '<p class="quotation-note quotation-scroll-hint">欄位較多時可左右滑動查看完整表格。</p>' : ''}
    <p class="quotation-note">${usesSplitItemTable(visibleCols())
      ? '客戶正式版依報價單範本顯示項次、品名、單位與單價。單價採議價，未填則用漲價，再不然用原價。空白列會保留，方便列印。'
      : '已勾選的欄位會印在這張報價單上。原價、漲價、議價等欄位較多時，品項改為單欄全寬表格，其餘版面維持新格式。議價未填時保持空白，留給客人填寫。'}</p>
    <div class="quotation-paper-stage"><div class="quotation-paper-scale">${paperHtml(current)}</div></div>`;
  }

  function applyPreviewChrome(root) {
    root.dataset.font = fontLevel;
    root.style.setProperty('--quotation-ui-scale', String(FONT_SCALES[fontLevel] || 1));
    const stage = root.querySelector('.quotation-paper-stage');
    const wrap = root.querySelector('.quotation-paper-scale');
    const paper = root.querySelector('#quotation-paper');
    if (!stage || !wrap || !paper) return;
    wrap.style.transform = 'none';
    wrap.style.width = '794px';
    wrap.style.height = '';
    paper.style.zoom = '1';
    paper.style.width = '794px';
    paper.style.minWidth = '794px';
    paper.style.maxWidth = '794px';
    paper.style.fontSize = '';
    const fontScale = FONT_SCALES[fontLevel] || 1;
    paper.style.setProperty('--q-font-scale', String(fontScale));
    paper.dataset.font = fontLevel;
    const avail = Math.max(240, stage.clientWidth - 8);
    const fit = Math.min(1, avail / 794);
    const scale = previewZoom === 'fit' ? fit : Number(previewZoom);
    wrap.style.transformOrigin = 'top left';
    wrap.style.transform = `scale(${scale})`;
    wrap.style.width = (794 * scale) + 'px';
    wrap.style.height = (paper.offsetHeight * scale) + 'px';
  }

  function render(root) {
    const day = today();
    const classified = classifyOfficial(quotes, day);
    root.innerHTML = `<section class="panel quotation-panel">
      <div class="quotation-head"><div><h2>報價單編輯器</h2><p class="quotation-note">${esc(officialHeaderText(quotes, day))}。歷史版本可查看、複製、匯出或標成正式報價。</p></div>
      <button type="button" class="primary" data-new>＋ 新報價</button></div>
      <div class="quotation-mode" role="tablist" aria-label="報價版本">
        <button type="button" data-preview-mode="internal" class="${previewMode === 'internal' ? 'on' : ''}">內部核價版（給老闆）</button>
        <button type="button" data-preview-mode="customer" class="${previewMode === 'customer' ? 'on' : ''}">客戶正式版（出 PDF）</button>
      </div>
      <div class="quotation-mobile-tabs"><button type="button" data-pane="edit" class="${pane === 'edit' ? 'on' : ''}">編輯</button><button type="button" data-pane="preview" class="${pane === 'preview' ? 'on' : ''}">預覽</button></div>
      <div class="quotation-layout" data-pane="${pane}">
        <div class="quotation-versions">${quotes.map((q) => `<button type="button" class="quotation-version${current && current.id === q.id ? ' active' : ''}" data-open="${esc(q.id)}"><strong>${esc(q.category)} · ${esc(q.title)}${officialBadge(q, q.officialStatus || classified.statusById[q.id])}</strong><small>${esc(q.versionNote)} · ${esc((q.updatedAt || q.createdAt || '').toString().slice(0, 10))}${q.effectiveDate ? ' · 啟用 ' + esc(q.effectiveDate) : ''}</small></button>`).join('') || '<div class="empty">還沒有報價版本。</div>'}</div>
        <div>${editorHtml(current)}<div class="quotation-paper-wrap">${previewToolsHtml()}</div></div>
      </div>
    </section>
    <dialog class="quotation-preview-dialog" id="quotation-preview-dialog"></dialog>`;
    bind(root);
    applyPreviewChrome(root);
  }

  async function reload() {
    const data = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations');
    quotes = data.quotations || [];
    if (current?.id) current = quotes.find((q) => q.id === current.id) || current;
  }

  function readForm(root) {
    const data = collect(root);
    if (data.category === '__custom__' || (!CATS.includes(data.category) && root.querySelector('[name="customCategory"]')?.value)) {
      data.category = root.querySelector('[name="customCategory"]').value.trim() || data.category;
    }
    const custom = root.querySelector('[name="customCategory"]')?.value.trim();
    if (root.querySelector('[name="category"]')?.value === '__custom__') data.category = custom;
    return data;
  }

  function syncCurrent(root) {
    current = {...current, ...readForm(root)};
    return current;
  }

  function refreshPaper(root) {
    const box = root.querySelector('.quotation-paper-wrap');
    if (!box) return;
    box.innerHTML = previewToolsHtml();
    bindPreviewTools(root);
    applyPreviewChrome(root);
  }

  function currentVersionNote(root) {
    return String(root.querySelector('[name="versionNote"]')?.value || current?.versionNote || '');
  }

  function syncVersionNote(root, note) {
    const input = root.querySelector('[name="versionNote"]');
    if (input) input.value = note;
    if (current) current.versionNote = note;
  }

  function askVersionNote(message, defaultNote) {
    const note = prompt(message, defaultNote);
    if (note === null) return {cancelled: true};
    const trimmed = String(note).trim();
    if (!trimmed) return {error: '請填寫版本備註'};
    return {note: trimmed};
  }

  function cancelledError() {
    const err = new Error('cancelled');
    err.cancelled = true;
    return err;
  }

  async function saveDraft(root, extra = {}) {
    const {promptVersionNote, ...rest} = extra;
    const data = {...readForm(root), ...rest};
    const existingNote = String(data.versionNote || currentVersionNote(root) || '').trim();
    const shouldPrompt = promptVersionNote === true || !existingNote;
    if (shouldPrompt) {
      const asked = askVersionNote('請填寫版本備註（將顯示於版本紀錄）', currentVersionNote(root) || existingNote);
      if (asked.cancelled) throw cancelledError();
      if (asked.error) throw new Error(asked.error);
      data.versionNote = asked.note;
      syncVersionNote(root, asked.note);
    }
    const path = '/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations' + (current.id ? '/' + encodeURIComponent(current.id) : '');
    const saved = await ctx.api(path, current.id ? 'PUT' : 'POST', {
      ...data,
      payload: {
        ...data.payload,
        sections: (data.payload.sections || []).map((section) => ({
          ...section,
          items: (section.items || []).filter((item) => String(item.name || '').trim()),
        })),
      },
    });
    current = saved.quotation;
    dirty = false;
    await reload();
    return saved;
  }

  function showPreview(preview, onConfirm) {
    const dlg = document.getElementById('quotation-preview-dialog');
    const rows = (preview.items || []).map((item) => `<tr>
      <td data-label="報價品項">${esc(item.department)}／${esc(item.name)}</td>
      <td data-label="價格總表">${esc(item.sheetHotelName || '—')}／${esc(item.sheetDepartment || '—')}／${esc(item.sheetItemName || '—')}</td>
      <td class="quotation-kind-${esc(item.kind)}" data-label="比對">${esc(item.kindLabel)}${item.conflict ? '<div class="quotation-warn">' + esc(item.conflictLabel || '生效日衝突警示') + '</div>' : ''}${item.aliasNote ? '<div class="quotation-note">' + esc(item.aliasNote) + '</div>' : ''}</td>
      <td data-label="目前總表">${item.sheetBlank ? '空白' : (item.sheetPrice == null ? (item.currentPrice == null ? '尚無' : fmt(item.currentPrice)) : fmt(item.sheetPrice))}</td>
      <td data-label="報價">${item.newPrice == null ? '—' : fmt(item.newPrice)}</td>
      <td data-label="差額">${item.delta == null ? '—' : fmt(item.delta)}</td>
    </tr>`).join('');
    const mapped = (preview.mappedHotels || [preview.matchedHotelName]).filter(Boolean).join('、') || '（尚未對到）';
    dlg.innerHTML = `<div class="dialog-head"><h2>價格總表寫入差異</h2><button type="button" data-close-preview>✕</button></div>
      <p class="quotation-preview-lead">啟用日 <strong>${esc(preview.effectiveDate)}</strong></p>
      <p class="quotation-preview-lead">對到的價格總表名稱：<strong>${esc(mapped)}</strong></p>
      ${(preview.warnings || []).map((w) => `<div class="quotation-warn">${esc(w)}</div>`).join('')}
      <div class="table-wrap"><table class="quotation-diff"><thead><tr><th>報價品項</th><th>價格總表</th><th>比對</th><th>目前總表</th><th>報價</th><th>差額</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="quotation-note">新增 ${preview.counts.new} · 變動 ${preview.counts.changed} · 相同 ${preview.counts.same} · 衝突 ${preview.counts.conflict} · 不明確 ${preview.counts.ambiguous || 0} · 將寫入 ${preview.counts.append || 0}</p>
      <div class="actions"><button type="button" data-close-preview>關閉</button>${onConfirm ? '<button type="button" class="primary" data-confirm-apply>再次寫入</button>' : ''}</div>`;
    dlg.showModal();
    dlg.querySelectorAll('[data-close-preview]').forEach((b) => b.onclick = () => dlg.close());
    const confirmBtn = dlg.querySelector('[data-confirm-apply]');
    if (confirmBtn && onConfirm) confirmBtn.onclick = async () => {
      try {
        await onConfirm();
        dlg.close();
      } catch (err) { ctx.notify(err.message || '寫入失敗'); }
    };
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportBasename(quote) {
    const header = quote?.payload?.header || {};
    const client = String(header.companyName || ctx.orgName || '報價單').replace(/[\\/:*?"<>|]/g, '_').trim() || '報價單';
    const date = String(header.quoteDate || today()).replace(/[\\/:*?"<>|]/g, '_');
    return `${client}_報價單_${date}`;
  }

  function resetPaperCapture(root) {
    const layout = root.querySelector('.quotation-layout');
    const wrap = root.querySelector('.quotation-paper-wrap');
    const stage = root.querySelector('.quotation-paper-stage');
    const scale = root.querySelector('.quotation-paper-scale');
    const paper = document.getElementById('quotation-paper');
    if (layout) layout.dataset.pane = 'preview';
    if (wrap) { wrap.style.display = 'block'; wrap.style.visibility = 'visible'; }
    if (stage) { stage.style.overflow = 'visible'; stage.style.maxWidth = 'none'; }
    if (scale) { scale.style.transform = 'none'; scale.style.width = '794px'; scale.style.height = ''; }
    if (paper) {
      paper.style.zoom = '1';
      paper.style.width = '794px';
      paper.style.minWidth = '794px';
      paper.style.maxWidth = '794px';
      paper.style.visibility = 'visible';
      paper.style.display = 'flex';
    }
    return paper;
  }

  async function capturePaper(root, scale) {
    if (!window.html2canvas) throw new Error('圖片元件尚未載入');
    const paper = resetPaperCapture(root);
    if (!paper || paper.offsetWidth < 100 || paper.offsetHeight < 100) throw new Error('報價單預覽尚未完成，請稍後再匯出');
    return window.html2canvas(paper, {
      scale,
      backgroundColor: '#ffffff',
      useCORS: true,
      scrollX: 0,
      scrollY: 0,
      onclone(doc) {
        const cloned = doc.getElementById('quotation-paper');
        const layout = doc.querySelector('.quotation-layout');
        if (layout) layout.dataset.pane = 'preview';
        doc.querySelectorAll('.quotation-paper-wrap, .quotation-paper-stage, .quotation-paper-scale').forEach((el) => {
          el.style.display = 'block';
          el.style.visibility = 'visible';
          el.style.transform = 'none';
          el.style.overflow = 'visible';
          el.style.width = '794px';
          el.style.height = 'auto';
        });
        if (cloned) {
          cloned.style.display = 'flex';
          cloned.style.visibility = 'visible';
          cloned.style.width = '794px';
          cloned.style.zoom = '1';
        }
      },
    });
  }

  function jsPdfCtor() {
    return window.jspdf?.jsPDF || window.jsPDF || null;
  }

  async function canvasToA4Pdf(canvas, filename) {
    const JsPDF = jsPdfCtor();
    if (!JsPDF) throw new Error('PDF 元件尚未載入');
    if (!canvas || canvas.width < 100 || canvas.height < 100) throw new Error('報價單畫面擷取失敗');
    const pdf = new JsPDF({orientation: 'portrait', unit: 'pt', format: 'a4', compress: true});
    const pageW = 595.28;
    const pageH = 841.89;
    const pxPerPt = canvas.width / pageW;
    const pagePx = Math.max(1, Math.floor(pageH * pxPerPt));
    let y = 0;
    let page = 0;
    while (y < canvas.height - 1) {
      const sliceH = Math.min(pagePx, canvas.height - y);
      const slice = document.createElement('canvas');
      slice.width = canvas.width;
      slice.height = sliceH;
      const ctx2d = slice.getContext('2d');
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, slice.width, slice.height);
      ctx2d.drawImage(canvas, 0, y, canvas.width, sliceH, 0, 0, canvas.width, sliceH);
      if (page) pdf.addPage('a4', 'portrait');
      pdf.addImage(slice.toDataURL('image/jpeg', 0.93), 'JPEG', 0, 0, pageW, sliceH / pxPerPt);
      y += sliceH;
      page += 1;
    }
    pdf.save(filename);
  }

  function quoteFromImport(data) {
    if (data?.payload?.sections) {
      return {
        category: data.category || current.category,
        title: data.title || current.title,
        versionNote: data.versionNote || data.version_note || '',
        effectiveDate: data.effectiveDate || data.effective_date || '',
        payload: data.payload,
      };
    }
    const quote = data?.quote && typeof data.quote === 'object' ? data.quote : data;
    if (!quote || !Array.isArray(quote.items) && !Array.isArray(quote.sections)) throw new Error('匯入失敗，請使用本工具匯出的 JSON 備份。');
    const header = {
      ...(current.payload.header || {}),
      companyName: quote.clientName || quote.companyName || current.payload.header.companyName,
      clientTaxId: quote.clientTaxId || '',
      quoteDate: quote.quoteDate || today(),
      validUntil: quote.validUntil || addDays(quote.quoteDate || today(), 30),
      contact: quote.clientContact || quote.contact || '',
      phone: quote.clientPhone || quote.phone || '',
      email: quote.clientEmail || quote.email || '',
      preparer: quote.preparer || '',
      pct: Number(quote.pct) || 0,
      negPct: Number(quote.negPct) || 0,
      calcMode: quote.source || quote.calcMode || 'up',
    };
    const items = Array.isArray(quote.sections)
      ? null
      : (quote.items || []).map((item) => ({
        name: item.name || '',
        spec: item.spec || '',
        unit: item.unit || '件',
        price: item.price ?? '',
        note: item.note || '',
        up: item.up == null ? '' : item.up,
        neg: item.neg == null ? '' : item.neg,
      }));
    return {
      category: current.category,
      title: current.title,
      versionNote: '',
      effectiveDate: current.effectiveDate || '',
      payload: {
        header,
        sections: items ? [{department: current.category, items}] : quote.sections,
      },
    };
  }

  function bindPreviewTools(root) {
    root.querySelectorAll('[data-zoom]').forEach((b) => b.onclick = () => {
      previewZoom = b.dataset.zoom;
      root.querySelectorAll('[data-zoom]').forEach((btn) => btn.classList.toggle('on', btn.dataset.zoom === previewZoom));
      applyPreviewChrome(root);
    });
    root.querySelectorAll('[data-font]').forEach((b) => b.onclick = () => {
      fontLevel = b.dataset.font;
      root.querySelectorAll('[data-font]').forEach((btn) => btn.classList.toggle('on', btn.dataset.font === fontLevel));
      applyPreviewChrome(root);
    });
  }

  function bind(root) {
    root.querySelector('[data-new]')?.addEventListener('click', () => {
      current = emptyQuote(ctx.orgName, '房務');
      previewMode = 'customer';
      columns = defaultColumns('customer');
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => {
      current = quotes.find((q) => q.id === b.dataset.open);
      previewMode = current?.payload?.header?.previewMode === 'internal' ? 'internal' : 'customer';
      columns = normalizeColumns(current?.payload?.header?.columns, previewMode);
      render(root);
    });
    root.querySelectorAll('button[data-pane]').forEach((b) => b.onclick = () => { pane = b.dataset.pane; render(root); });
    root.querySelectorAll('[data-preview-mode]').forEach((b) => b.onclick = () => {
      previewMode = b.dataset.previewMode;
      columns = defaultColumns(previewMode);
      syncCurrent(root);
      current.payload.header.previewMode = previewMode;
      current.payload.header.columns = columns.slice();
      dirty = true;
      render(root);
    });
    root.querySelector('[data-apply-terms]')?.addEventListener('click', () => {
      const note = root.querySelector('[name="headerNote"]');
      if (note) note.value = DEFAULT_TERMS;
      syncCurrent(root);
      dirty = true;
      refreshPaper(root);
    });
    root.querySelector('[data-recalc-date]')?.addEventListener('click', () => {
      const quoteDate = root.querySelector('[name="quoteDate"]')?.value;
      if (!quoteDate) return;
      const until = root.querySelector('[name="validUntil"]');
      if (until) until.value = addDays(quoteDate, 30);
      syncCurrent(root);
      current.payload.header.validUntilManual = false;
      dirty = true;
      refreshPaper(root);
    });
    const clearUpOverrides = () => {
      current.payload.sections.forEach((section) => section.items.forEach((item) => { item.up = ''; }));
    };
    root.querySelectorAll('[data-pct]').forEach((b) => b.onclick = () => {
      const pct = root.querySelector('[name="pct"]');
      if (pct) pct.value = b.dataset.pct;
      syncCurrent(root);
      current.payload.header.pct = Number(b.dataset.pct);
      clearUpOverrides();
      dirty = true;
      render(root);
    });
    root.querySelector('[data-reset-up]')?.addEventListener('click', () => {
      syncCurrent(root);
      clearUpOverrides();
      dirty = true;
      render(root);
    });
    root.querySelector('[data-fill-neg]')?.addEventListener('click', () => {
      syncCurrent(root);
      const negPct = Number(current.payload.header.negPct);
      if (!Number.isFinite(negPct)) { ctx.notify('請輸入有效的議價幅度。'); return; }
      current.payload.sections.forEach((section) => {
        section.items.forEach((item) => { item.neg = fmt(round1((Number(item.price) || 0) * (1 + negPct / 100))); });
      });
      dirty = true;
      render(root);
    });
    root.querySelector('[data-clear-neg]')?.addEventListener('click', () => {
      syncCurrent(root);
      current.payload.sections.forEach((section) => section.items.forEach((item) => { item.neg = ''; }));
      dirty = true;
      render(root);
    });
    root.querySelector('[data-add-section]')?.addEventListener('click', () => {
      syncCurrent(root);
      current.payload.sections.push({department: current.category, items: [emptyItem(current.category)]});
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-add-item]').forEach((b) => b.onclick = () => {
      syncCurrent(root);
      const idx = Number(b.closest('.quotation-section').dataset.section);
      current.payload.sections[idx].items.push(emptyItem(current.payload.sections[idx].department));
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-del-item]').forEach((b) => b.onclick = () => {
      syncCurrent(root);
      const section = b.closest('.quotation-section');
      const row = b.closest('.quotation-item');
      const si = Number(section.dataset.section);
      const ii = Number(row.dataset.item);
      if (current.payload.sections[si].items.length === 1) current.payload.sections[si].items = [emptyItem(current.payload.sections[si].department)];
      else current.payload.sections[si].items.splice(ii, 1);
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-move-item]').forEach((b) => b.onclick = () => {
      syncCurrent(root);
      const section = b.closest('.quotation-section');
      const row = b.closest('.quotation-item');
      const si = Number(section.dataset.section);
      const ii = Number(row.dataset.item);
      const next = ii + (b.dataset.moveItem === 'up' ? -1 : 1);
      const items = current.payload.sections[si].items;
      if (next < 0 || next >= items.length) return;
      [items[ii], items[next]] = [items[next], items[ii]];
      dirty = true;
      render(root);
    });
    root.querySelector('[data-save]')?.addEventListener('click', async () => {
      try { await saveDraft(root, {promptVersionNote: true}); render(root); ctx.notify('報價版本已儲存'); if (ctx.onSaved) ctx.onSaved(); }
      catch (err) { if (err.cancelled) return; ctx.notify(err.message || '儲存失敗'); }
    });
    root.querySelector('[data-dup]')?.addEventListener('click', async () => {
      try {
        const inputNote = (root.querySelector('[name="versionNote"]')?.value || '').trim();
        const baseNote = inputNote || current.versionNote || current.title || '';
        const defaultNote = baseNote.endsWith('（複製）') ? baseNote : (baseNote + '（複製）');
        const asked = askVersionNote('請填寫新版本的版本備註', defaultNote);
        if (asked.cancelled) return;
        if (asked.error) { ctx.notify(asked.error); return; }
        const saved = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/duplicate', 'POST', {versionNote: asked.note});
        current = saved.quotation; dirty = false; await reload(); render(root); ctx.notify('已複製成新版本');
      } catch (err) { ctx.notify(err.message || '複製失敗'); }
    });
    root.querySelector('[data-preview-diff]')?.addEventListener('click', async () => {
      try {
        const data = readForm(root);
        if (!current.id) { ctx.notify('請先儲存報價'); return; }
        const preview = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/preview-apply', 'POST', {
          effectiveDate: data.effectiveDate || current.effectiveDate, payload: current.payload, category: current.category,
        });
        showPreview(preview, current.isOfficial ? async () => {
          const result = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/apply', 'POST', {
            confirm: true, effectiveDate: data.effectiveDate || current.effectiveDate, payload: current.payload, category: current.category, versionNote: current.versionNote, title: current.title,
          });
          current = result.quotation; dirty = false; await reload(); render(root);
          ctx.notify(result.summary?.ok === false ? '價格總表寫入失敗：' + (result.summary.sheetError || result.summary.sheet?.error || '未知原因') : '已再次寫入價格總表');
        } : null);
      } catch (err) { ctx.notify(err.message || '無法產生差異預覽'); }
    });
    root.querySelector('[data-official]')?.addEventListener('click', async () => {
      try {
        const data = readForm(root);
        if (!data.effectiveDate) { ctx.notify('正式報價必須填寫啟用日（合約有效日期）'); return; }
        const saved = await saveDraft(root, {effectiveDate: data.effectiveDate, isOfficial: true});
        dirty = false; await reload(); render(root);
        const apply = saved.apply || {};
        const scheduled = data.effectiveDate > today();
        if (apply.ok === false) ctx.notify('正式報價已儲存，但價格總表寫入失敗：' + (apply.error || '未知原因'));
        else ctx.notify(scheduled ? '已排程正式報價，並寫入價格總表，將於 ' + data.effectiveDate + ' 生效' : '正式報價已寫入價格總表');
        if (ctx.onSaved) ctx.onSaved();
      } catch (err) { if (err.cancelled) return; ctx.notify(err.message || '無法確認正式報價'); }
    });
    root.querySelector('[data-print]')?.addEventListener('click', () => {
      syncCurrent(root);
      refreshPaper(root);
      window.print();
    });
    root.querySelector('[data-pdf]')?.addEventListener('click', async () => {
      try {
        if (!jsPdfCtor()) throw new Error('PDF 元件尚未載入');
        syncCurrent(root);
        refreshPaper(root);
        const canvas = await capturePaper(root, 2);
        applyPreviewChrome(root);
        await canvasToA4Pdf(canvas, exportBasename(current) + '.pdf');
        ctx.notify('已下載 A4 直式 PDF。');
      } catch (err) {
        applyPreviewChrome(root);
        ctx.notify(err.message || '匯出 PDF 失敗');
      }
    });
    root.querySelector('[data-xlsx]')?.addEventListener('click', async () => {
      try {
        syncCurrent(root);
        const payload = {
          category: current.category,
          title: current.title,
          versionNote: current.versionNote,
          effectiveDate: current.effectiveDate,
          orgName: ctx.orgName,
          columns: visibleCols(),
          payload: current.payload,
        };
        const headers = {'Content-Type': 'application/json'};
        if (ctx.csrf) headers['X-CSRF-Token'] = ctx.csrf;
        const res = await fetch('/api/quotations/export-xlsx', {
          method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(payload),
        });
        if (!res.ok) {
          let message = '匯出 Excel 失敗';
          try { message = (await res.json()).error || message; } catch {}
          throw new Error(message);
        }
        const blob = await res.blob();
        downloadBlob(blob, exportBasename(current) + '.xlsx');
        ctx.notify('已下載 Excel 報價單。');
      } catch (err) { ctx.notify(err.message || '匯出 Excel 失敗'); }
    });
    root.querySelector('[data-png]')?.addEventListener('click', async () => {
      try {
        syncCurrent(root);
        const canvas = await capturePaper(root, 3);
        applyPreviewChrome(root);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const filename = exportBasename(current) + '.png';
        try {
          await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]);
          ctx.notify('已複製高清報價單圖片，可貼到 LINE。');
        } catch {
          downloadBlob(blob, filename);
          ctx.notify('無法寫入剪貼簿，已改為下載高清圖片。');
        }
      } catch (err) { ctx.notify(err.message || '匯出圖片失敗，可改用匯出 PDF'); }
    });
    root.querySelector('[data-export-json]')?.addEventListener('click', () => {
      syncCurrent(root);
      const blob = new Blob([JSON.stringify({
        category: current.category,
        title: current.title,
        versionNote: current.versionNote,
        effectiveDate: current.effectiveDate,
        payload: current.payload,
      }, null, 2)], {type: 'application/json'});
      downloadBlob(blob, (ctx.orgName || '報價單') + '_報價備份.json');
    });
    root.querySelector('[data-import-json]')?.addEventListener('click', () => root.querySelector('[data-json-file]')?.click());
    root.querySelector('[data-json-file]')?.addEventListener('change', async (e) => {
      try {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const imported = quoteFromImport(JSON.parse(await file.text()));
        current = {...current, ...imported, id: current.id, isOfficial: false};
        previewMode = current.payload?.header?.previewMode === 'internal' ? 'internal' : previewMode;
        columns = normalizeColumns(current.payload?.header?.columns, previewMode);
        dirty = true;
        render(root);
        ctx.notify('已匯入 JSON，請確認後儲存版本。');
      } catch (err) {
        ctx.notify(err.message || '匯入失敗，請使用本工具匯出的 JSON 備份。');
      } finally {
        e.target.value = '';
      }
    });
    bindPreviewTools(root);
    const headerFromEditor = () => ({
      ...(current?.payload?.header || {}),
      calcMode: root.querySelector('[name="calcMode"]')?.value || current?.payload?.header?.calcMode || 'up',
      pct: Number(root.querySelector('[name="pct"]')?.value || 0),
    });
    const itemFromRow = (row) => {
      const upEl = row.querySelector('[name="itemUp"]');
      return {
        price: row.querySelector('[name="itemPrice"]')?.value,
        up: upEl?.dataset.upOverride === '1' ? (upEl.value || '') : '',
        neg: row.querySelector('[name="itemNeg"]')?.value,
      };
    };
    const refreshItemLive = (row, header, {syncUpInput = false} = {}) => {
      if (!row) return;
      const item = itemFromRow(row);
      const c = calcItem(item, header);
      const live = row.querySelector('.quotation-item-live');
      if (live) live.innerHTML = `<span>漲價 ${fmt(c.up)}</span><span>差價 ${fmt(c.diff)}</span><span>議價差價 ${c.hasNeg ? fmt(c.negdiff) : '—'}</span><span>最終單價 ${fmt(c.unit)}</span>`;
      const upEl = row.querySelector('[name="itemUp"]');
      if (upEl) {
        upEl.placeholder = fmt(c.computedUp);
        if (syncUpInput && upEl.dataset.upOverride !== '1') {
          upEl.value = item.price === '' || item.price == null ? '' : fmt(c.computedUp);
        }
      }
    };
    const refreshAllItemLive = ({syncUpInput = false} = {}) => {
      const header = headerFromEditor();
      root.querySelectorAll('.quotation-item').forEach((row) => refreshItemLive(row, header, {syncUpInput}));
    };
    const applyColumnToggle = (el) => {
      if (!el?.dataset?.col) return true;
      const key = el.dataset.col;
      const next = el.checked
        ? COL_KEYS.filter((k) => k === key || columns.includes(k))
        : columns.filter((k) => k !== key);
      if (!next.length) {
        el.checked = true;
        ctx.notify?.('請至少選擇一個欄位。');
        return false;
      }
      columns = next;
      return true;
    };
    root.querySelectorAll('.quotation-editor input, .quotation-editor select, .quotation-editor textarea').forEach((el) => {
      el.addEventListener('input', () => {
        if (el.dataset.col) return;
        dirty = true;
        if (el.name === 'validUntil') current.payload.header.validUntilManual = true;
        if (el.name === 'quoteDate' && current.payload.header.validUntilManual !== true) {
          const until = root.querySelector('[name="validUntil"]');
          if (until && el.value) until.value = addDays(el.value, 30);
        }
        if (el.name === 'itemUp') {
          el.dataset.upOverride = el.value === '' ? '' : '1';
        }
        if (el.name === 'pct') {
          root.querySelectorAll('[name="itemUp"]').forEach((upEl) => { upEl.dataset.upOverride = ''; });
        }
        if (el.name === 'itemPrice') {
          const upEl = el.closest('.quotation-item')?.querySelector('[name="itemUp"]');
          if (upEl && upEl.dataset.upOverride !== '1') {
            const header = headerFromEditor();
            const price = el.value;
            upEl.value = price === '' ? '' : fmt(calcItem({price, up: ''}, header).computedUp);
          }
        }
        syncCurrent(root);
        refreshPaper(root);
        if (el.name === 'pct' || el.name === 'calcMode') refreshAllItemLive({syncUpInput: el.name === 'pct'});
        else {
          const row = el.closest('.quotation-item');
          if (row && (el.name === 'itemPrice' || el.name === 'itemNeg' || el.name === 'itemUp')) {
            refreshItemLive(row, headerFromEditor(), {syncUpInput: el.name === 'itemPrice' || (el.name === 'itemUp' && el.value === '')});
          }
        }
      });
      el.addEventListener('change', () => {
        if (!applyColumnToggle(el)) return;
        dirty = true;
        if (el.name === 'pct') {
          root.querySelectorAll('[name="itemUp"]').forEach((upEl) => { upEl.dataset.upOverride = ''; });
        }
        syncCurrent(root);
        refreshPaper(root);
        if (el.name === 'pct' || el.name === 'calcMode') refreshAllItemLive({syncUpInput: el.name === 'pct'});
      });
    });
  }

  window.CompanyQuotations = {
    calcItem,
    isDirty() { return dirty; },
    async mount(root, options) {
      ctx = options || {};
      if (!root) return;
      if (!ctx.nasMode) {
        root.innerHTML = '<section class="panel quotation-panel"><h2>報價單編輯器</h2><p class="quotation-note">請登入 NAS 後，在客戶頁的合約與價格使用報價單與版本紀錄。</p></section>';
        return;
      }
      root.innerHTML = '<section class="panel quotation-panel"><p class="quotation-note">報價單載入中…</p></section>';
      try {
        await reload();
        current = quotes[0] || emptyQuote(ctx.orgName, '房務');
        previewMode = current?.payload?.header?.previewMode === 'internal' ? 'internal' : 'customer';
        columns = normalizeColumns(current?.payload?.header?.columns, previewMode);
        dirty = false;
        render(root);
        window.addEventListener('resize', () => applyPreviewChrome(root));
        window.addEventListener('beforeprint', () => {
          const wrap = root.querySelector('.quotation-paper-scale');
          const paper = root.querySelector('#quotation-paper');
          if (wrap) { wrap.style.transform = 'none'; wrap.style.width = '794px'; wrap.style.height = ''; }
          if (paper) { paper.style.zoom = '1'; paper.style.width = '794px'; }
        });
        window.addEventListener('afterprint', () => applyPreviewChrome(root));
      } catch (err) {
        root.innerHTML = '<section class="panel quotation-panel"><div class="empty">' + esc(err.message || '無法載入報價單') + '</div></section>';
      }
    },
  };
})();
