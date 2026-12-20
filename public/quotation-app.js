/* 客戶頁報價單編輯器：版本存在 NAS Postgres，不寫 localStorage、不塞進 PUT /api/state。 */
(function () {
  'use strict';
  const CATS = ['房務', '餐廳', '制服', '客衣', '其他'];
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
  let ctx = {};
  let quotes = [];
  let current = null;
  let pane = 'edit';
  let dirty = false;

  function emptyQuote(orgName, category) {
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
          quoteDate: today(),
          validUntil: '',
          quoteNo: '',
          contact: '',
          phone: '',
          email: '',
          preparer: '',
          contactWindow: '黃彥銘',
          contactMobile: '0912-931609',
          note: '',
          calcMode: 'original',
          pct: 0,
          negPct: 0,
        },
        sections: [{department: category || '房務', items: [{name: '', spec: '', unit: '件', price: '', note: '', department: category || '房務'}]}],
      },
    };
  }

  function unitPrice(item, header) {
    const original = round1(Number(item.price) || 0);
    const up = round1(original * (1 + (Number(header.pct) || 0) / 100));
    if (header.calcMode === 'up') return up;
    if (header.calcMode === 'neg') return item.neg === '' || item.neg == null ? up : round1(item.neg);
    return original;
  }

  function collect(root) {
    const g = (name) => root.querySelector('[name="' + name + '"]');
    const header = {
      companyName: g('companyName')?.value || '',
      clientTaxId: g('clientTaxId')?.value || '',
      quoteDate: g('quoteDate')?.value || today(),
      validUntil: g('validUntil')?.value || '',
      quoteNo: g('quoteNo')?.value || '',
      contact: g('contact')?.value || '',
      phone: g('phone')?.value || '',
      email: g('email')?.value || '',
      preparer: g('preparer')?.value || '',
      contactWindow: g('contactWindow')?.value || '',
      contactMobile: g('contactMobile')?.value || '',
      note: g('headerNote')?.value || '',
      calcMode: g('calcMode')?.value || 'original',
      pct: Number(g('pct')?.value || 0),
      negPct: Number(g('negPct')?.value || 0),
    };
    const sections = Array.from(root.querySelectorAll('.quotation-section')).map((sec) => {
      const department = sec.querySelector('[name="department"]')?.value || current.category;
      const items = Array.from(sec.querySelectorAll('.quotation-item')).map((row) => ({
        name: row.querySelector('[name="itemName"]')?.value || '',
        spec: row.querySelector('[name="itemSpec"]')?.value || '',
        unit: row.querySelector('[name="itemUnit"]')?.value || '件',
        price: row.querySelector('[name="itemPrice"]')?.value || '',
        note: row.querySelector('[name="itemNote"]')?.value || '',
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

  function paperHtml(quote) {
    const header = quote.payload.header || {};
    const assets = window.QuotationAssets || {};
    const sections = quote.payload.sections || [];
    let n = 0;
    const body = sections.map((sec) => {
      const rows = (sec.items || []).filter((i) => i.name).map((item) => {
        n += 1;
        const price = unitPrice(item, header);
        return `<tr><td>${n}</td><td>${esc(item.name)}${item.spec ? '<div style="color:#5b6b7c;font-size:11px">' + esc(item.spec) + '</div>' : ''}</td><td>${esc(item.unit)}</td><td>${fmt(price)}</td><td>${esc(item.note)}</td></tr>`;
      }).join('');
      return `<div class="q-section-title">${esc(sec.department)}</div><table class="qtable"><thead><tr><th>項次</th><th>品名 / 規格</th><th>單位</th><th>單價</th><th>備註</th></tr></thead><tbody>${rows || '<tr><td colspan="5">尚未加入品項</td></tr>'}</tbody></table>`;
    }).join('');
    const count = sections.reduce((a, s) => a + (s.items || []).filter((i) => i.name).length, 0);
    return `<article class="q-paper" id="quotation-paper">
      <div class="q-header">${assets.logo ? `<img class="logo" alt="百麒國際股份有限公司" src="${assets.logo}">` : ''}
        <div class="q-meta"><div>百麒國際股份有限公司</div><div>統一編號：96842769 ｜ 電話：(07) 375-6936</div><div>高雄市仁武區八德西路81巷63號</div></div></div>
      <div class="q-title"><div class="zh">報 價 單</div><div class="en">QUOTATION</div></div>
      <div class="q-info">
        <table><caption>客戶資料</caption>
          <tr><th>客戶名稱</th><td>${esc(header.companyName)}</td></tr>
          <tr><th>統一編號</th><td>${esc(header.clientTaxId)}</td></tr>
          <tr><th>聯絡人</th><td>${esc(header.contact)}</td></tr>
          <tr><th>電話</th><td>${esc(header.phone)}</td></tr>
        </table>
        <table><caption>報價資訊</caption>
          <tr><th>報價日期</th><td>${esc(header.quoteDate)}</td></tr>
          <tr><th>有效期限</th><td>${esc(header.validUntil || quote.effectiveDate || '')}</td></tr>
          <tr><th>部門分類</th><td>${esc(quote.category)}</td></tr>
          <tr><th>聯絡窗口</th><td>${esc(header.contactWindow)} ${esc(header.contactMobile)}</td></tr>
        </table>
      </div>
      ${body}
      <div class="q-sum">共 ${count} 項 · 報價皆不含稅</div>
      <div class="q-terms"><div>${esc(header.note || '※洗滌物品未列出者，以雙方議價訂定之。※本公司報價皆不含稅。')}</div>${assets.qr ? `<img alt="聯絡 QR" src="${assets.qr}">` : ''}</div>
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
        <label>聯絡人<input name="contact" value="${esc(h.contact || '')}"></label>
        <label>電話<input name="phone" value="${esc(h.phone || '')}"></label>
        <label>Email<input name="email" value="${esc(h.email || '')}"></label>
        <label>製表人<input name="preparer" value="${esc(h.preparer || '')}"></label>
        <label>計價方式<select name="calcMode"><option value="original"${h.calcMode === 'original' ? ' selected' : ''}>原價</option><option value="up"${h.calcMode === 'up' ? ' selected' : ''}>漲價</option><option value="neg"${h.calcMode === 'neg' ? ' selected' : ''}>議價</option></select></label>
        <label>漲幅 %<input name="pct" type="number" step="0.1" value="${esc(h.pct ?? 0)}"></label>
        <label class="quotation-wide">備註<textarea name="headerNote">${esc(h.note || '')}</textarea></label>
        <input type="hidden" name="quoteNo" value="${esc(h.quoteNo || '')}">
        <input type="hidden" name="contactWindow" value="${esc(h.contactWindow || '黃彥銘')}">
        <input type="hidden" name="contactMobile" value="${esc(h.contactMobile || '0912-931609')}">
        <input type="hidden" name="negPct" value="${esc(h.negPct ?? 0)}">
      </div>
      ${sections.map((sec, si) => `<div class="quotation-section" data-section="${si}">
        <label>部門／分類<input name="department" value="${esc(sec.department)}"></label>
        ${(sec.items || []).map((item) => `<div class="quotation-item">
          <label>品項<input name="itemName" value="${esc(item.name)}"></label>
          <label>規格／尺寸<input name="itemSpec" value="${esc(item.spec || '')}"></label>
          <label>單位<input name="itemUnit" value="${esc(item.unit || '件')}"></label>
          <label>單價<input name="itemPrice" type="number" step="0.1" value="${esc(item.price ?? '')}"></label>
          <label>備註<input name="itemNote" value="${esc(item.note || '')}"></label>
          <button type="button" data-del-item>刪</button>
        </div>`).join('')}
        <button type="button" data-add-item>＋ 品項</button>
      </div>`).join('')}
      <div class="quotation-actions">
        <button type="button" data-add-section>＋ 部門</button>
        <button type="button" class="primary" data-save>儲存版本</button>
        <button type="button" data-dup ${quote.id ? '' : 'disabled'}>複製成新版本</button>
        <button type="button" data-official ${quote.id ? '' : 'disabled'}>確認正式報價</button>
        <button type="button" data-print>列印 / PDF</button>
        <button type="button" data-png>匯出圖片</button>
      </div>
      <p class="quotation-note">正式報價會先跳出寫入前差異比對，確認後才更新客戶價格與價格總表。同一客戶可同時保留房務、餐廳、制服等多份正式報價。</p>
    </div>`;
  }

  function render(root) {
    const official = quotes.filter((q) => q.isOfficial).map((q) => q.category).join('、') || '尚無';
    root.innerHTML = `<section class="panel quotation-panel">
      <div class="quotation-head"><div><h2>報價單編輯器</h2><p class="quotation-note">目前正式報價：${esc(official)}。歷史版本可查看、複製、匯出或標成正式報價。</p></div>
      <button type="button" class="primary" data-new>＋ 新報價</button></div>
      <div class="quotation-mobile-tabs"><button type="button" data-pane="edit" class="${pane === 'edit' ? 'on' : ''}">編輯</button><button type="button" data-pane="preview" class="${pane === 'preview' ? 'on' : ''}">預覽</button></div>
      <div class="quotation-layout" data-pane="${pane}">
        <div class="quotation-versions">${quotes.map((q) => `<button type="button" class="quotation-version${current && current.id === q.id ? ' active' : ''}" data-open="${esc(q.id)}"><strong>${esc(q.category)} · ${esc(q.title)}${q.isOfficial ? '<span class="quotation-badge">正式報價</span>' : ''}</strong><small>${esc(q.versionNote)} · ${esc((q.updatedAt || q.createdAt || '').toString().slice(0, 10))}${q.effectiveDate ? ' · 啟用 ' + esc(q.effectiveDate) : ''}</small></button>`).join('') || '<div class="empty">還沒有報價版本。</div>'}</div>
        <div>${editorHtml(current)}<div class="quotation-paper-wrap">${paperHtml(current)}</div></div>
      </div>
    </section>
    <dialog class="quotation-preview-dialog" id="quotation-preview-dialog"></dialog>`;
    bind(root);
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

  async function saveDraft(root, extra = {}) {
    const data = {...readForm(root), ...extra};
    if (!data.versionNote.trim()) {
      const note = prompt('請填寫版本說明');
      if (!note) throw new Error('請填寫版本說明');
      data.versionNote = note;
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
    return current;
  }

  function showPreview(preview, onConfirm) {
    const dlg = document.getElementById('quotation-preview-dialog');
    const rows = (preview.items || []).map((item) => `<tr>
      <td data-label="品項">${esc(item.department)}／${esc(item.name)}</td>
      <td class="quotation-kind-${esc(item.kind)}" data-label="比對">${esc(item.kindLabel)}${item.conflict ? '<div class="quotation-warn">生效日衝突警示</div>' : ''}</td>
      <td data-label="目前出帳價">${item.currentPrice == null ? '尚無出帳價' : fmt(item.currentPrice) + (item.sourceLabel ? '（' + esc(item.sourceLabel) + '）' : '')}</td>
      <td data-label="報價">${item.newPrice == null ? '—' : fmt(item.newPrice)}</td>
      <td data-label="差額">${item.delta == null ? '—' : fmt(item.delta)}</td>
    </tr>`).join('');
    dlg.innerHTML = `<div class="dialog-head"><h2>寫入前差異比對預覽</h2><button type="button" data-close-preview>✕</button></div>
      <p class="quotation-preview-lead">啟用日 <strong>${esc(preview.effectiveDate)}</strong></p>
      <p class="quotation-preview-lead">對到的飯店名稱可調整：</p>
      <label>價格總表飯店名稱<input id="quotation-hotel-name" value="${esc(preview.matchedHotelName)}"></label>
      <label style="display:flex;gap:8px;align-items:center;margin:8px 0"><input id="quotation-skip-same" type="checkbox" ${preview.skipUnchanged ? 'checked' : ''}> 略過價格相同的品項，避免價格總表重複列</label>
      ${(preview.warnings || []).map((w) => `<div class="quotation-warn">${esc(w)}</div>`).join('')}
      <div class="table-wrap"><table class="quotation-diff"><thead><tr><th>品項</th><th>比對</th><th>目前出帳價</th><th>報價</th><th>差額</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="quotation-note">新增 ${preview.counts.new} · 變動 ${preview.counts.changed} · 相同 ${preview.counts.same} · 衝突 ${preview.counts.conflict}</p>
      <div class="actions"><button type="button" data-close-preview>取消</button><button type="button" class="primary" data-confirm-apply>確認寫入</button></div>`;
    dlg.showModal();
    dlg.querySelectorAll('[data-close-preview]').forEach((b) => b.onclick = () => dlg.close());
    dlg.querySelector('[data-confirm-apply]').onclick = async () => {
      try {
        await onConfirm({
          hotelName: dlg.querySelector('#quotation-hotel-name').value.trim(),
          skipUnchanged: dlg.querySelector('#quotation-skip-same').checked,
        });
        dlg.close();
      } catch (err) { ctx.notify(err.message || '寫入失敗'); }
    };
  }

  function bind(root) {
    root.querySelector('[data-new]')?.addEventListener('click', () => { current = emptyQuote(ctx.orgName, '房務'); dirty = true; render(root); });
    root.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => { current = quotes.find((q) => q.id === b.dataset.open); render(root); });
    root.querySelectorAll('button[data-pane]').forEach((b) => b.onclick = () => { pane = b.dataset.pane; render(root); });
    root.querySelector('[data-add-section]')?.addEventListener('click', () => {
      current = {...current, ...readForm(root)};
      current.payload.sections.push({department: current.category, items: [{name: '', spec: '', unit: '件', price: '', note: ''}]});
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-add-item]').forEach((b) => b.onclick = () => {
      current = {...current, ...readForm(root)};
      const idx = Number(b.closest('.quotation-section').dataset.section);
      current.payload.sections[idx].items.push({name: '', spec: '', unit: '件', price: '', note: ''});
      dirty = true;
      render(root);
    });
    root.querySelectorAll('[data-del-item]').forEach((b) => b.onclick = () => {
      const row = b.closest('.quotation-item');
      row.remove();
    });
    root.querySelector('[data-save]')?.addEventListener('click', async () => {
      try { await saveDraft(root); render(root); ctx.notify('報價版本已儲存'); if (ctx.onSaved) ctx.onSaved(); }
      catch (err) { ctx.notify(err.message || '儲存失敗'); }
    });
    root.querySelector('[data-dup]')?.addEventListener('click', async () => {
      try {
        const note = (root.querySelector('[name="versionNote"]')?.value || '').trim() || ('複製自 ' + (current.versionNote || current.title));
        const saved = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/duplicate', 'POST', {versionNote: note});
        current = saved.quotation; dirty = false; await reload(); render(root); ctx.notify('已複製成新版本');
      } catch (err) { ctx.notify(err.message || '複製失敗'); }
    });
    root.querySelector('[data-official]')?.addEventListener('click', async () => {
      try {
        const data = readForm(root);
        if (!data.effectiveDate) { ctx.notify('正式報價必須填寫啟用日（合約有效日期）'); return; }
        await saveDraft(root, {effectiveDate: data.effectiveDate, isOfficial: false});
        const preview = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/preview-apply', 'POST', {
          effectiveDate: data.effectiveDate, hotelName: ctx.orgName, skipUnchanged: true, payload: current.payload, category: current.category,
        });
        showPreview(preview, async ({hotelName, skipUnchanged}) => {
          const result = await ctx.api('/api/organizations/' + encodeURIComponent(ctx.orgId) + '/quotations/' + encodeURIComponent(current.id) + '/apply', 'POST', {
            confirm: true, hotelName, skipUnchanged, effectiveDate: data.effectiveDate, payload: current.payload, category: current.category, versionNote: current.versionNote, title: current.title,
          });
          current = result.quotation; dirty = false; await reload(); render(root);
          ctx.notify(result.summary?.sheet?.error ? '客戶價格已更新，但價格總表寫入失敗：' + result.summary.sheet.error : '正式報價已寫入');
          if (ctx.onSaved) ctx.onSaved();
        });
      } catch (err) { ctx.notify(err.message || '無法產生差異預覽'); }
    });
    root.querySelector('[data-print]')?.addEventListener('click', () => window.print());
    root.querySelector('[data-png]')?.addEventListener('click', async () => {
      try {
        if (!window.html2canvas) throw new Error('圖片元件尚未載入');
        const canvas = await window.html2canvas(document.getElementById('quotation-paper'), {scale: 2, backgroundColor: '#ffffff', useCORS: true});
        const a = document.createElement('a');
        a.download = (ctx.orgName || '報價單') + '_報價單.png';
        a.href = canvas.toDataURL('image/png');
        a.click();
      } catch (err) { ctx.notify(err.message || '匯出圖片失敗，可改用列印 / PDF'); }
    });
    root.querySelectorAll('.quotation-editor input, .quotation-editor select, .quotation-editor textarea').forEach((el) => {
      el.addEventListener('input', () => { dirty = true; });
      el.addEventListener('change', () => {
        dirty = true;
        const paper = root.querySelector('.quotation-paper-wrap');
        if (!paper) return;
        current = {...current, ...readForm(root)};
        paper.innerHTML = paperHtml(current);
      });
    });
  }

  window.CompanyQuotations = {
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
        dirty = false;
        render(root);
      } catch (err) {
        root.innerHTML = '<section class="panel quotation-panel"><div class="empty">' + esc(err.message || '無法載入報價單') + '</div></section>';
      }
    },
  };
})();
