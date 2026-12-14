// 只在 NAS 後端呼叫設備系統。金鑰放在 Authorization，不進網頁、不寫進錯誤訊息。

export class EquipmentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'EquipmentError';
  }
}

const RETRYABLE = new Set(['offline', 'unavailable', 'unconfigured', 'not_deployed']);
export const equipmentRetryable = (error) => RETRYABLE.has(error?.code);

export function createEquipmentClient({baseUrl = '', apiKey = '', fetchImpl = fetch, timeoutMs = 5000} = {}) {
  const root = String(baseUrl || '').trim().replace(/\/+$/, '');
  const key = String(apiKey || '').trim();
  let cache = null;

  function configured() { return Boolean(root); }

  async function request(method, path, body) {
    if (!root) throw new EquipmentError('unconfigured', '尚未設定設備系統網址');
    const headers = {Accept: 'application/json'};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers.Authorization = `Bearer ${key}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(root + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === 'EquipmentError') throw error;
      throw new EquipmentError('offline', '設備系統連不上');
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (response.status === 401 || response.status === 403) throw new EquipmentError('unauthorized', '設備系統金鑰不正確，請檢查 NAS 的 EQUIPMENT_API_KEY');
    if ((method === 'PUT' || method === 'DELETE') && (response.status === 404 || response.status === 405)) {
      const apiError = data && typeof data.error === 'string' ? data.error : '';
      const undeployed = response.status === 405 || !apiError || /Cannot (?:PUT|DELETE)/.test(text || '');
      if (undeployed) throw new EquipmentError('not_deployed', '設備系統尚未提供修改或刪除，已先留在公司大腦，更新後會自動再試');
      if (apiError === 'equipment_not_found') throw new EquipmentError('not_found', '設備系統找不到這台機器');
      throw new EquipmentError('not_found', '設備系統找不到這筆維修');
    }
    if (response.status === 404) throw new EquipmentError('not_found', '設備系統找不到這台機器');
    if (response.status === 409) throw new EquipmentError('conflict', '設備系統已有不同內容的同一筆維修');
    if (response.status >= 400 && response.status < 500) throw new EquipmentError('invalid', '設備系統拒絕這筆維修');
    if (!response.ok) throw new EquipmentError('unavailable', '設備系統暫時連不上');
    return data;
  }

  return {
    configured,
    async listLayout({fresh = false} = {}) {
      if (!fresh && cache && Date.now() - cache.at < 15000) return cache.body;
      const body = await request('GET', '/api/layout');
      cache = {at: Date.now(), body};
      return body;
    },
    async saveRepair(equipmentId, record) {
      const data = await request('POST', `/api/repairs/${encodeURIComponent(equipmentId)}`, record);
      cache = null;
      if (data && data.ok === false) throw new EquipmentError('invalid', '設備系統沒有確認這筆維修');
      return data || {ok: true};
    },
    async updateRepair(equipmentId, record) {
      const data = await request('PUT', `/api/repairs/${encodeURIComponent(equipmentId)}/${encodeURIComponent(record.id)}`, record);
      cache = null;
      if (data && data.ok === false) throw new EquipmentError('invalid', '設備系統沒有確認這筆維修');
      return data || {ok: true};
    },
    async deleteRepair(equipmentId, id) {
      const data = await request('DELETE', `/api/repairs/${encodeURIComponent(equipmentId)}/${encodeURIComponent(id)}`);
      cache = null;
      return data || {ok: true};
    },
  };
}
