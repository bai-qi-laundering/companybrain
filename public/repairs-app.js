/* 設備商維修紀錄：寫一筆，同時記在這家廠商與設備系統。金額不記入損益。 */
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const money = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('zh-TW', {maximumFractionDigits: 2}));
  const today = () => new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
  const CSS = `
  .repair-note{color:var(--muted);font-size:14px;margin:0 0 12px}
  .repair-form{display:grid;gap:10px}
  .repair-form label{font-size:13px;color:var(--muted);display:block}
  .repair-form input,.repair-form select,.repair-form textarea{width:100%;box-sizing:border-box;margin-top:4px;border:1px solid var(--line);border-radius:6px;padding:10px 12px;font-size:16px;background:#fff;color:var(--ink);min-height:44px}
  .repair-form textarea{min-height:88px;line-height:1.45}
  .repair-actions{display:flex;gap:8px}
  .repair-actions button{flex:1;min-height:44px;border-radius:6px;border:1px solid var(--line);background:#fff;font-size:16px}
  .repair-actions .primary{background:var(--green);color:#fff;border-color:var(--green)}
  .repair-actions .danger{color:#9d4930}
  .repair-banner{background:#fff6e0;border-left:3px solid var(--ochre);padding:8px 10px;border-radius:4px;font-size:14px;margin:0 0 12px}
  .repair-card{border:1px solid var(--line);border-radius:8px;padding:12px;margin:10px 0;background:#fff}
  .repair-card h3{font-size:16px;margin:0 0 6px}
  .repair-card p{margin:4px 0;font-size:15px;white-space:pre-wrap}
  .repair-meta{color:var(--muted);font-size:13px}
  .repair-status{display:inline-block;font-size:12px;border-radius:8px;padding:2px 8px;margin-right:6px}
  .repair-status.ok{background:#e5f6ea}
  .repair-status.wait{background:#fff6e0}
  .repair-status.bad{background:#fde8e8;color:#a33}
  .repair-card .repair-actions{margin-top:10px}
  .repair-card button{min-height:44px;margin-top:8px;border:1px solid var(--line);border-radius:6px;padding:8px 12px;background:#fff;font-size:16px}
  .repair-invoice{font-size:14px;margin-top:6px}
  .repair-photos{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
  .repair-photos a{display:block;width:96px;height:96px;border-radius:8px;overflow:hidden;border:1px solid var(--line);background:#eef2ee}
  .repair-photos img{width:100%;height:100%;object-fit:cover}
  `;
  let ctx = {};

  function ensureCss() {
    if ($('#repair-style')) return;
    const style = document.createElement('style');
    style.id = 'repair-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function statusLabel(repair) {
    if (repair.source === 'equipment') return '<span class="repair-status ok">設備系統寫入</span>';
    if (repair.syncStatus === 'synced') return '<span class="repair-status ok">兩邊都有</span>';
    if (repair.syncStatus === 'error') return '<span class="repair-status bad">設備系統沒寫入</span>';
    return '<span class="repair-status wait">已記在廠商，設備系統待寫入</span>';
  }

  function photosHtml(repair) {
    const photos = (Array.isArray(repair.photos) ? repair.photos : []).filter((photo) => photo && /^https?:\/\//.test(photo.url));
    if (!photos.length) return '';
    return `<div class="repair-photos">${photos.map((photo, index) => {
      const url = esc(photo.url);
      const thumb = esc(/^https?:\/\//.test(photo.thumbnailUrl || '') ? photo.thumbnailUrl : photo.url);
      return `<a href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"><img alt="照片 ${index + 1}" src="${thumb}" referrerpolicy="no-referrer"></a>`;
    }).join('')}</div>`;
  }

  function card(repair) {
    const invoices = (repair.invoices || []).map((item) => `發票 ${esc(item.invoiceNumber || '（無號碼）')}・${esc(item.category || '')}${item.total != null ? '・' + esc(money(item.total)) + ' 元' : ''}`).join('<br>');
    return `<article class="repair-card">
      <h3>${esc(repair.date || '')}　${esc(repair.equipmentName || repair.equipmentId || '')}</h3>
      <div>${statusLabel(repair)}<span class="repair-status">${esc(repair.type || '維修')}</span>${repair.status ? `<span class="repair-status wait">${esc(repair.status)}</span>` : ''}</div>
      <p>師傅：${esc(repair.technician || '—')}</p>
      ${repair.reporter ? `<p>回報：${esc(repair.reporter)}</p>` : ''}
      <p>故障與處理：${esc(repair.issue || '—')}</p>
      ${photosHtml(repair)}
      ${repair.parts ? `<p>零件：${esc(repair.parts)}</p>` : ''}
      ${repair.notes ? `<p>備註：${esc(repair.notes)}</p>` : ''}
      <p class="repair-meta">${repair.amount == null ? '金額未填（不記入損益）' : '金額 ' + esc(money(repair.amount)) + ' 元（不記入損益，請用發票）'}</p>
      ${repair.syncError && repair.syncStatus !== 'synced' ? `<p class="repair-meta">${esc(repair.syncError)}</p>` : ''}
      ${invoices ? `<p class="repair-invoice">已對到：<br>${invoices}</p>` : ''}
      ${repair.syncAction === 'delete' ? `<button type="button" data-retry="${esc(repair.id)}">再試一次刪除</button>` : `<div class="repair-actions"><button type="button" data-edit="${esc(repair.id)}">編輯</button><button type="button" class="danger" data-delete="${esc(repair.id)}">刪除</button></div>${repair.source === 'companybrain' && repair.syncStatus !== 'synced' ? `<button type="button" data-retry="${esc(repair.id)}">再試一次寫入設備系統</button>` : ''}`}
    </article>`;
  }

  async function draw(root) {
    const orgId = root.dataset.org;
    const orgName = root.dataset.name || '';
    if (!ctx.nasMode) {
      root.innerHTML = '<p class="empty">請在 NAS 上的公司大腦填寫維修紀錄。這個示範網頁不會連到設備系統。</p>';
      return;
    }
    root.innerHTML = '<p class="repair-note">正在讀取機台與維修紀錄…</p>';
    let data;
    try { data = await ctx.api('/api/equipment-repairs?orgId=' + encodeURIComponent(orgId)); }
    catch (error) { root.innerHTML = `<p class="empty">${esc(error.message || '無法載入維修紀錄')}</p>`; return; }
    if (!root.isConnected || root.dataset.org !== orgId) return;
    const machines = data.machines || [];
    const repairs = data.repairs || [];
    const unlinked = data.unlinkedInvoices || [];
    root.innerHTML = `
      <p class="repair-note">寫一筆就會同時記在「${esc(orgName)}」，以及設備系統那台機器的維修紀錄。金額不會自動記入損益，帳以發票為準。</p>
      ${data.message ? `<p class="repair-banner">${esc(data.message)}${data.online ? '' : ' 已填的紀錄會先留在這家廠商，連線後自動再試。'}</p>` : ''}
      <form class="repair-form" id="repair-form">
        <label>維修日期<input type="date" name="date" required max="${esc(today())}" value="${esc(today())}"></label>
        <label>機台<select name="equipmentId" required><option value="">請選擇</option>${machines.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.type ? '（' + esc(m.type) + '）' : ''}</option>`).join('')}</select></label>
        <label>維修師傅<input name="technician" required maxlength="100" placeholder="例如：方師父" autocomplete="name"></label>
        <label>類型<select name="type"><option value="維修">維修</option><option value="故障">故障</option></select></label>
        <label>狀態<select name="status"><option value="">（未標）</option><option>待修</option><option>處理中</option><option>已修復</option></select></label>
        <label>回報人（選填）<input name="reporter" maxlength="100" placeholder="選填" autocomplete="name"></label>
        <label>故障與處理<textarea name="issue" required maxlength="4000" placeholder="例如：來廠維修 ICC 皮帶"></textarea></label>
        <label>更換零件<input name="parts" maxlength="2000" placeholder="未更換可留白"></label>
        <label>備註<textarea name="notes" maxlength="4000" placeholder="選填"></textarea></label>
        <label>金額（選填，不記入損益）<input name="amount" inputmode="decimal" type="number" min="0" step="0.01" placeholder="不知道可留白"></label>
        <div class="repair-actions"><button class="primary" type="submit">儲存維修紀錄</button><button type="button" data-cancel hidden>取消編輯</button></div>
      </form>
      <h3 style="margin:18px 0 0">紀錄</h3>
      <div id="repair-list">${repairs.map(card).join('') || '<p class="empty">還沒有對到這家的維修紀錄。</p>'}</div>
      ${unlinked.length ? `<h3 style="margin:18px 0 8px">尚未對到單筆維修的發票</h3>${unlinked.map((item) => `<p class="repair-invoice">${esc(item.date || '')} ${esc(item.invoiceNumber || '（無號碼）')}・${esc(item.category)}・${item.total == null ? '' : esc(money(item.total)) + ' 元'}${(item.machines || []).map((m) => esc(m.name)).filter(Boolean).join('、')}</p>`).join('')}` : ''}`;
    const form = $('#repair-form', root);
    const byId = new Map(repairs.map((item) => [item.id, item]));
    let idempotencyKey = null;
    let editingId = null;
    let sending = false;
    const submitButton = form.querySelector('[type="submit"]');
    const cancelButton = form.querySelector('[data-cancel]');
    function payloadFromForm() {
      const el = form.elements;
      const machine = machines.find((item) => item.id === el.equipmentId.value);
      return {
        orgId,
        equipmentId: el.equipmentId.value,
        equipmentName: machine?.name || el.equipmentId.selectedOptions?.[0]?.textContent?.replace(/（[^）]*）$/, '') || el.equipmentId.value,
        date: el.date.value,
        technician: el.technician.value,
        issue: el.issue.value,
        parts: el.parts.value,
        notes: el.notes.value,
        amount: el.amount.value === '' ? null : Number(el.amount.value),
        type: el.type.value,
        status: el.status.value,
        reporter: el.reporter.value,
      };
    }
    function resetForm() {
      editingId = null;
      form.reset();
      form.elements.date.value = today();
      form.elements.type.value = '維修';
      submitButton.textContent = '儲存維修紀錄';
      cancelButton.hidden = true;
    }
    cancelButton.onclick = () => resetForm();
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (sending) return;
      const el = form.elements;
      if (!el.equipmentId.value) { ctx.notify?.('請選擇機台'); return; }
      sending = true;
      const editing = editingId;
      if (!editing) idempotencyKey ||= (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      submitButton.disabled = true;
      try {
        const body = payloadFromForm();
        const result = editing
          ? await ctx.api('/api/equipment-repairs/' + encodeURIComponent(editing), 'PUT', body)
          : await ctx.api('/api/equipment-repairs', 'POST', {...body, idempotencyKey});
        idempotencyKey = null;
        ctx.notify?.(result.message || '已儲存');
        await draw(root);
      } catch (error) {
        ctx.notify?.(error.message || '儲存失敗');
        submitButton.disabled = false;
      } finally { sending = false; }
    };
    $$('[data-edit]', root).forEach((button) => {
      button.onclick = () => {
        const repair = byId.get(button.dataset.edit);
        if (!repair) return;
        const select = form.elements.equipmentId;
        if (repair.equipmentId && ![...select.options].some((option) => option.value === repair.equipmentId)) {
          const option = document.createElement('option');
          option.value = repair.equipmentId;
          option.textContent = repair.equipmentName || repair.equipmentId;
          select.appendChild(option);
        }
        editingId = repair.id;
        form.elements.date.value = repair.date || today();
        form.elements.equipmentId.value = repair.equipmentId || '';
        form.elements.technician.value = repair.technician || '';
        form.elements.type.value = repair.type === '故障' ? '故障' : '維修';
        form.elements.status.value = repair.status || '';
        form.elements.reporter.value = repair.reporter || '';
        form.elements.issue.value = repair.issue || '';
        form.elements.parts.value = repair.parts || '';
        form.elements.notes.value = repair.notes || '';
        form.elements.amount.value = repair.amount == null ? '' : repair.amount;
        submitButton.textContent = '儲存修改';
        cancelButton.hidden = false;
        form.scrollIntoView({block: 'start'});
      };
    });
    $$('[data-delete]', root).forEach((button) => {
      button.onclick = async () => {
        if (sending) return;
        if (!window.confirm('確定刪除這筆維修紀錄？設備系統上的同一筆也會一併刪除。')) return;
        sending = true;
        button.disabled = true;
        try {
          const result = await ctx.api('/api/equipment-repairs/' + encodeURIComponent(button.dataset.delete), 'DELETE', {orgId});
          ctx.notify?.(result.message || '已刪除');
          await draw(root);
        } catch (error) {
          ctx.notify?.(error.message || '刪除失敗');
          button.disabled = false;
          sending = false;
        }
      };
    });
    $$('[data-retry]', root).forEach((button) => {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await ctx.api('/api/equipment-repairs/' + button.dataset.retry + '/retry', 'POST', {});
          ctx.notify?.(result.message || '已再試');
          await draw(root);
        } catch (error) {
          ctx.notify?.(error.message || '再試失敗');
          button.disabled = false;
        }
      };
    });
  }

  window.CompanyRepairs = {
    mount(root, options) {
      ctx = options || {};
      ensureCss();
      if (!root) return;
      draw(root);
    },
  };
})();
