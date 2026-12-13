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
  .repair-actions button{flex:1;min-height:44px;border-radius:6px;border:1px solid var(--line);background:#fff}
  .repair-actions .primary{background:var(--green);color:#fff;border-color:var(--green)}
  .repair-banner{background:#fff6e0;border-left:3px solid var(--ochre);padding:8px 10px;border-radius:4px;font-size:14px;margin:0 0 12px}
  .repair-card{border:1px solid var(--line);border-radius:8px;padding:12px;margin:10px 0;background:#fff}
  .repair-card h3{font-size:16px;margin:0 0 6px}
  .repair-card p{margin:4px 0;font-size:15px;white-space:pre-wrap}
  .repair-meta{color:var(--muted);font-size:13px}
  .repair-status{display:inline-block;font-size:12px;border-radius:8px;padding:2px 8px;margin-right:6px}
  .repair-status.ok{background:#e5f6ea}
  .repair-status.wait{background:#fff6e0}
  .repair-status.bad{background:#fde8e8;color:#a33}
  .repair-card button{min-height:44px;margin-top:8px;border:1px solid var(--line);border-radius:6px;padding:8px 12px;background:#fff}
  .repair-invoice{font-size:14px;margin-top:6px}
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

  function card(repair) {
    const invoices = (repair.invoices || []).map((item) => `發票 ${esc(item.invoiceNumber || '（無號碼）')}・${esc(item.category || '')}${item.total != null ? '・' + esc(money(item.total)) + ' 元' : ''}`).join('<br>');
    return `<article class="repair-card">
      <h3>${esc(repair.date || '')}　${esc(repair.equipmentName || repair.equipmentId || '')}</h3>
      <div>${statusLabel(repair)}</div>
      <p>師傅：${esc(repair.technician || '—')}</p>
      <p>故障與處理：${esc(repair.issue || '—')}</p>
      ${repair.parts ? `<p>零件：${esc(repair.parts)}</p>` : ''}
      ${repair.notes ? `<p>備註：${esc(repair.notes)}</p>` : ''}
      <p class="repair-meta">${repair.amount == null ? '金額未填（不記入損益）' : '金額 ' + esc(money(repair.amount)) + ' 元（不記入損益，請用發票）'}</p>
      ${repair.syncError && repair.syncStatus !== 'synced' ? `<p class="repair-meta">${esc(repair.syncError)}</p>` : ''}
      ${invoices ? `<p class="repair-invoice">已對到：<br>${invoices}</p>` : ''}
      ${repair.source === 'companybrain' && repair.syncStatus !== 'synced' ? `<button type="button" data-retry="${esc(repair.id)}">再試一次寫入設備系統</button>` : ''}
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
        <label>故障與處理<textarea name="issue" required maxlength="4000" placeholder="例如：來廠維修 ICC 皮帶"></textarea></label>
        <label>更換零件<input name="parts" maxlength="2000" placeholder="未更換可留白"></label>
        <label>備註<textarea name="notes" maxlength="4000" placeholder="選填"></textarea></label>
        <label>金額（選填，不記入損益）<input name="amount" inputmode="decimal" type="number" min="0" step="0.01" placeholder="不知道可留白"></label>
        <div class="repair-actions"><button class="primary" type="submit">儲存維修紀錄</button></div>
      </form>
      <h3 style="margin:18px 0 0">紀錄</h3>
      <div id="repair-list">${repairs.map(card).join('') || '<p class="empty">還沒有對到這家的維修紀錄。</p>'}</div>
      ${unlinked.length ? `<h3 style="margin:18px 0 8px">尚未對到單筆維修的發票</h3>${unlinked.map((item) => `<p class="repair-invoice">${esc(item.date || '')} ${esc(item.invoiceNumber || '（無號碼）')}・${esc(item.category)}・${item.total == null ? '' : esc(money(item.total)) + ' 元'}${(item.machines || []).map((m) => esc(m.name)).filter(Boolean).join('、')}</p>`).join('')}` : ''}`;
    const form = $('#repair-form', root);
    let idempotencyKey = null;
    let sending = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (sending) return;
      const el = form.elements;
      if (!el.equipmentId.value) { ctx.notify?.('請選擇機台'); return; }
      sending = true;
      idempotencyKey ||= (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      const button = form.querySelector('[type="submit"]');
      button.disabled = true;
      try {
        const machine = machines.find((item) => item.id === el.equipmentId.value);
        const result = await ctx.api('/api/equipment-repairs', 'POST', {
          orgId,
          idempotencyKey,
          equipmentId: el.equipmentId.value,
          equipmentName: machine?.name || el.equipmentId.value,
          date: el.date.value,
          technician: el.technician.value,
          issue: el.issue.value,
          parts: el.parts.value,
          notes: el.notes.value,
          amount: el.amount.value === '' ? null : Number(el.amount.value),
        });
        idempotencyKey = null;
        ctx.notify?.(result.message || '已儲存');
        await draw(root);
      } catch (error) {
        ctx.notify?.(error.message || '儲存失敗');
        button.disabled = false;
      } finally { sending = false; }
    };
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
