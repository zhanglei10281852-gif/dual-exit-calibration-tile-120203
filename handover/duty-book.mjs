// 接收端值班簿：接续工具的唯一业务状态文件。
// 原子写（临时文件 + rename），所有业务记录 append-only 审计；可被 CLI / HTTP 服务 / 测试
// 以各自进程打开同一文件（每次命令重新加载，服务进程内常驻并在每次变更后落盘）。

import { readFile, rename, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DomainError, pointKey } from './domain.mjs';

export const BOOK_VERSION = 1;

export async function loadInputs(inputsDir) {
  const read = async name => JSON.parse(await readFile(join(inputsDir, name), 'utf8'));
  const [caseFile, consumer, stationA, stationB] = await Promise.all([
    read('case.json'), read('consumer.json'), read('station-a.json'), read('station-b.json'),
  ]);
  return { case: caseFile, consumer, stationA, stationB };
}

function nowIso() {
  return new Date().toISOString();
}

/** 用 inputs/case.json + consumer.json 构造一本新值班簿（旧边角票作为既有事实入账）。 */
export function seedBookData(inputs, { now = nowIso() } = {}) {
  const { case: plan, consumer } = inputs;
  const data = {
    version: BOOK_VERSION,
    createdAt: now,
    updatedAt: now,
    consumer: consumer.consumer ?? '接收站值班簿',
    readbackFields: consumer.readback ?? ['ticket', 'tile', 'mount', 'window'],
    contract: consumer.contract ?? '',
    readback: { ...consumer.prior },
    case: plan,
    // 片与装位代次台账：换接线/改定标后旧装位转 superseded，新装位 epoch+1
    mounts: {},
    tickets: {},
    uses: {},
    facts: {},          // factKey -> 归一化现场证据（同一报告键的重投只更新代次）
    defects: {},        // pointKey -> { pointKey, tile, point, reportCount, shared, reports: [] }
    alignments: [],
    transports: {},
    appointments: {},
    receipts: {},       // 业务实收凭据 id -> receipt（幂等）
    receiptIndex: {},   // 去重键（设备报告键 / proof）-> receiptId
    queue: [],
    restrictions: {},
    deviceCommands: { north: {}, south: {} },
    cursors: { north: { boot: 1, after: 0 }, south: { boot: 1, after: 0 } },
    planEventLog: [],
    audit: [],
    counters: { appointment: 0, return: 0, queue: 0 },
  };

  for (const [tile, piece] of Object.entries(plan.pieces ?? {})) {
    const mount = piece.mount ?? 'unknown';
    data.mounts[`${tile}:${mount}`] = {
      tile, mount, epoch: 1,
      status: mount === 'unknown' ? 'identity-unknown' : 'active',
      orientation: piece.orientation ?? null,
      location: piece.location ?? null,
      firstMinute: null,
      lastMinute: null,
    };
  }

  // 既有现场观察（case.observations）作为种子证据，包括两份同点 bad-shared。
  (plan.observations ?? []).forEach((obs, index) => {
    const [tile, mount, sensor, point, result] = obs;
    const factKey = `seed:case-obs-${index}`;
    data.facts[factKey] = {
      factKey, station: 'case', source: 'inputs/case.json#observations', key: `case-obs-${index}`,
      kind: 'fieldObservation', minute: null, tile, mount, epoch: 1,
      sensor, point: [...point], result, generations: [], seeded: true,
    };
    if (String(result).startsWith('bad')) {
      const key = pointKey(tile, point);
      const defect = data.defects[key] ?? { pointKey: key, tile, point: [...point], reportCount: 0, shared: false, reports: [] };
      defect.reportCount += 1;
      defect.reports.push({ factKey, source: 'case-observations', sensor, result, minute: null });
      defect.shared = defect.reportCount > 1;
      data.defects[key] = defect;
    }
  });
  // control.badPoint 是资料点名的共同坏点，确保台账存在。
  if (plan.control?.badPoint) {
    const [tile, row, col] = plan.control.badPoint.split(':');
    const key = plan.control.badPoint;
    data.defects[key] ??= { pointKey: key, tile, point: [Number(row), Number(col)], reportCount: 0, shared: true, reports: [] };
    data.defects[key].shared = true;
  }

  // 旧边角凭条：minute 2 的 issue corner A + consumer.prior + control.priorAck。
  const prior = consumer.prior ?? { ticket: 'corner', tile: 'A', mount: 'j1', window: 'short' };
  const shortCoords = new Set((plan.views?.[prior.window] ?? []).map(p => pointKey(prior.tile, p)));
  data.tickets[prior.ticket] = {
    id: prior.ticket,
    kind: 'original',
    tile: prior.tile,
    mount: prior.mount,
    epoch: 1,
    window: prior.window,
    status: 'effective',
    issuedMinute: 2,
    issuedAt: now,
    basis: {
      source: 'consumer.json#prior',
      planEvent: [2, 'issue', prior.ticket, prior.tile],
      ack: plan.control?.priorAck ?? null,
      evidenceFactKeys: Object.values(data.facts)
        .filter(f => f.tile === prior.tile && f.mount === prior.mount
          && (Array.isArray(f.point) && shortCoords.has(pointKey(f.tile, f.point))))
        .map(f => f.factKey),
    },
    note: '原站已签的短窗（边角）凭条；按已签窗型与装位查询，换定标后也不得解释成整窗。',
  };
  data.uses.corner = { use: 'corner', ticketId: prior.ticket, since: now, history: [{ ticketId: prior.ticket, at: now, reason: '值班簿旧样例' }] };

  data.audit.push({ at: now, actor: 'system', action: 'book-seeded', detail: {
    consumer: data.consumer, readback: data.readback, tickets: Object.keys(data.tickets),
    control: plan.control,
  } });
  return data;
}

export class DutyBook {
  constructor(file, data) {
    this.file = file;
    this.data = data;
    this._writeChain = Promise.resolve();
  }

  static async load(file, inputs) {
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
      if (data.version !== BOOK_VERSION) throw new Error(`值班簿版本不兼容：${data.version}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!inputs) throw new Error(`值班簿不存在且未提供资料：${file}`);
      data = seedBookData(inputs);
      const book = new DutyBook(file, data);
      await book.persist();
      return book;
    }
    return new DutyBook(file, data);
  }

  static async open(file, inputs) {
    return DutyBook.load(file, inputs);
  }

  async persist() {
    const next = JSON.stringify(this.data, null, 2);
    const run = this._writeChain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file + '.writing', next, 'utf8');
      await rename(this.file + '.writing', this.file);
    });
    this._writeChain = run.catch(() => {});
    await run;
    this.data.updatedAt = nowIso();
  }

  /** 变更并落盘；fn 直接修改 this.data。 */
  async update(actor, action, detail, fn) {
    fn?.(this.data);
    this.data.audit.push({ at: nowIso(), actor: actor ?? 'unknown', action, detail: detail ?? null });
    if (this.data.audit.length > 500) this.data.audit = this.data.audit.slice(-500);
    await this.persist();
    return this.data;
  }

  audit(actor, action, detail) {
    this.data.audit.push({ at: nowIso(), actor: actor ?? 'unknown', action, detail: detail ?? null });
    if (this.data.audit.length > 500) this.data.audit = this.data.audit.slice(-500);
  }

  get casePlan() { return this.data.case; }

  requireTicket(id) {
    const ticket = this.data.tickets[id];
    if (!ticket) throw new DomainError('TICKET_NOT_FOUND', `没有票号 ${id}`, { ticketId: id });
    return ticket;
  }

  requireAppointment(id) {
    const appt = this.data.appointments[id];
    if (!appt) throw new DomainError('APPOINTMENT_NOT_FOUND', `没有复验安排 ${id}`, { appointmentId: id });
    return appt;
  }

  requireTransport(id) {
    const tr = this.data.transports[id];
    if (!tr) throw new DomainError('TRANSPORT_NOT_FOUND', `没有转运单 ${id}`, { transportId: id });
    return tr;
  }
}
