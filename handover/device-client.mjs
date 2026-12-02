// 现场模拟器 HTTP 客户端：封装 /device、/events（object 与 lines 两种来件格式）、
// /commands 的幂等提交与查询，以及演练面板 /panel/report、/panel/reboot。
// 所有序号、回证键、请求号都只在各自设备上有意义，因此客户端按 station 实例化。

export class BootConflictError extends Error {
  constructor(newBoot) {
    super(`设备代次已切换，当前 boot=${newBoot}`);
    this.name = 'BootConflictError';
    this.newBoot = newBoot;
  }
}

export class DeviceHttpError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.name = 'DeviceHttpError';
    this.status = status;
    this.body = body;
  }
}

async function parseJsonOrThrow(res) {
  const text = await res.text();
  let body = null;
  if (text.trim()) {
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
  }
  if (!res.ok) {
    throw new DeviceHttpError(res.status, body?.error ?? `设备返回 ${res.status}`, body);
  }
  return body;
}

export class DeviceClient {
  constructor(url, { fetchImpl = globalThis.fetch } = {}) {
    if (!url) throw new Error('DeviceClient 需要设备回环地址');
    this.url = url.replace(/\/+$/, '');
    this.fetch = fetchImpl;
  }

  async get(path) {
    const res = await this.fetch(this.url + path, { headers: { Accept: 'application/json' } });
    return parseJsonOrThrow(res);
  }

  async post(path, payload) {
    const res = await this.fetch(this.url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });
    return parseJsonOrThrow(res);
  }

  device() {
    return this.get('/device');
  }

  /**
   * 拉取一页事件。旧代次返回 409 时抛 BootConflictError（带新 boot），
   * 由 Workbench 重置游标后从新代次序号 1 重新追。
   * 返回 { boot, rows }，rows 统一为 {seq,kind,key,minute,payload}。
   */
  async events({ boot, after = 0, limit = 16 }) {
    const q = new URLSearchParams({ boot: String(boot), after: String(after), limit: String(limit) });
    const res = await this.fetch(`${this.url}/events?${q}`);
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      throw new BootConflictError(body.boot);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new DeviceHttpError(res.status, body?.error ?? `事件查询失败 ${res.status}`, body);
    }
    const contentType = res.headers.get('content-type') ?? '';
    const text = await res.text();
    if (contentType.includes('ndjson') || /^\s*\[/.test(text)) {
      const rows = text.split('\n').map(line => line.trim()).filter(Boolean).map((line) => {
        const [seq, kind, key, minute, payload] = JSON.parse(line);
        return { seq, kind, key, minute, payload };
      });
      return { boot, rows };
    }
    const body = JSON.parse(text);
    return { boot: body.boot ?? boot, rows: body.records ?? [] };
  }

  /** 提交动作请求；相同 id 重试返回 200 原状态，同 id 不同动作/对象返回 409。 */
  async postCommand({ id, verb, subject }) {
    return this.post('/commands', { id, verb, subject });
  }

  async commands() {
    const body = await this.get('/commands');
    return Array.isArray(body.records) ? body.records : Object.values(body.records ?? {});
  }

  /** 演练面板：重送报告（网络重发）或触发指定回证。 */
  async panelReport(key, commandId = null) {
    const payload = { key };
    if (commandId != null) payload.command = commandId;
    return this.post('/panel/report', payload);
  }

  async panelReboot() {
    return this.post('/panel/reboot', {});
  }
}

/** 等待模拟器进程打印回环地址并可查询（harness 已解析首行时一般不需要）。 */
export async function waitForDevice(url, { timeoutMs = 10_000, fetchImpl = globalThis.fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(url + '/device');
      if (res.ok) return await res.json();
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`设备在 ${timeoutMs}ms 内未上线：${url}${lastError ? '（' + lastError.message + '）' : ''}`);
}
