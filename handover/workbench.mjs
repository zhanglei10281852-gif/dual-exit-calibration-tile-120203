// 接续工作台：把两台现场模拟台、接收端值班簿与领域规则串成一条可办理的业务链。
//
// 办理主线：
//   原站 north-alignment：试测证据(n1) -> 限制 A 仅短窗 -> 建转运 T13（保装位 j1）
//     -> pack/dispatch 命令与封装/离场回证
//   接收站 south-review：receive 命令与实收回证(去重) -> 唯一复验位预约
//     U 独立校准(9–12，独立探头) 签独立整窗并交读窗 -> V 排队/改约/撤回
//     A 保装位中心补测(14–18，p-center) -> 与 corner 旧票组合签 full -> 交整窗读窗
//   接线变更 j1->j3：废止依赖 j1 装位的衍生组合票，追出受影响使用者；旧 corner 凭条保留，
//     U 独立票不受影响；重连 reconcile 依据持久依赖图与设备回证闭环并真正释放复验位。

import { DeviceClient, BootConflictError, DeviceHttpError } from './device-client.mjs';
import { DutyBook, loadInputs } from './duty-book.mjs';
import {
  DomainError, RESOURCE_REVIEW_SLOT, RESOURCE_DOCK, appointmentHoldsSlot, detectSlotCollisions,
  evaluateCombinedContinuation, findBookingSlots, intervalOverlaps,
  affectedByAlignmentChange, reviewSlotStatus, traceDependencies, verifyWindowChain,
  pointKey,
} from './domain.mjs';

const nowIso = () => new Date().toISOString();

export class Workbench {
  constructor({ book, inputs, devices = {}, fetchImpl } = {}) {
    if (!book) throw new Error('Workbench 需要 DutyBook');
    if (!inputs) throw new Error('Workbench 需要 inputs 资料');
    this.book = book;
    this.inputs = inputs;
    this.plan = inputs.case;
    this.clients = {
      north: devices.north ? new DeviceClient(devices.north, { fetchImpl }) : null,
      south: devices.south ? new DeviceClient(devices.south, { fetchImpl }) : null,
    };
    this._syncing = false;
  }

  static async open({ bookFile, inputsDir, inputs, devices = {}, fetchImpl } = {}) {
    const resolvedInputs = inputs ?? await loadInputs(inputsDir ?? new URL('../inputs/', import.meta.url).pathname);
    const book = await DutyBook.open(bookFile, resolvedInputs);
    return new Workbench({ book, inputs: resolvedInputs, devices, fetchImpl });
  }

  data() { return this.book.data; }

  device(station) {
    const client = this.clients[station];
    if (!client) throw new DomainError('DEVICE_NOT_CONFIGURED', `未配置 ${station} 设备地址`);
    return client;
  }

  async deviceStatus() {
    const out = {};
    for (const station of ['north', 'south']) {
      const client = this.clients[station];
      if (!client) { out[station] = { configured: false }; continue; }
      try {
        out[station] = { configured: true, reachable: true, ...await client.device() };
      } catch (error) {
        out[station] = { configured: true, reachable: false, error: error.message };
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- 同步/重连

  async sync({ stations = ['north', 'south'] } = {}) {
    const summary = {};
    for (const station of stations) {
      const client = this.clients[station];
      if (!client) { summary[station] = { configured: false, ingested: [], redeliveries: [], notes: [] }; continue; }
      summary[station] = await this.syncStation(station, client);
    }
    return summary;
  }

  async syncStation(station, client) {
    const d = this.book.data;
    const cursor = d.cursors[station];
    const result = { station, configured: true, boot: cursor.boot, ingested: [], redeliveries: [], notes: [], effects: [] };
    let guard = 0;
    // 追事件：409 代次切换时重置游标；新代次从 seq 1 重新追。
    while (guard < 64) {
      guard += 1;
      let page;
      try {
        page = await client.events({ boot: cursor.boot, after: cursor.after, limit: 16 });
      } catch (error) {
        if (error instanceof BootConflictError) {
          cursor.boot = error.newBoot;
          cursor.after = 0;
          result.boot = error.newBoot;
          result.notes.push(`设备重启切换到 boot=${error.newBoot}，游标重置`);
          this.book.audit('sync', 'device-boot', { station, boot: error.newBoot });
          continue;
        }
        throw error;
      }
      if (page.boot && page.boot !== cursor.boot) { cursor.boot = page.boot; result.boot = page.boot; }
      for (const row of page.rows) {
        const ingested = this.ingestEvent(station, row, cursor.boot);
        result.ingested.push(row.key);
        if (ingested.redelivery) result.redeliveries.push(row.key);
        result.effects.push(ingested.effect);
        cursor.after = Math.max(cursor.after, row.seq);
      }
      if (page.rows.length < 16) break;
    }
    await this.reconcileCommands(station, client);
    await this.book.persist();
    return result;
  }

  async reconcileCommands(station, client) {
    const map = this.book.data.deviceCommands[station] ??= {};
    let records = [];
    try { records = await client.commands(); } catch { return; }
    for (const rec of records) {
      const prev = map[rec.id] ?? {};
      map[rec.id] = {
        ...prev, id: rec.id, verb: rec.verb, subject: rec.subject,
        phase: rec.phase ?? prev.phase ?? 'accepted',
        receipt: rec.receipt ?? prev.receipt ?? null,
        reconciledAt: nowIso(),
      };
      // 设备侧已观察回证而值班簿里的预约仍挂着命令号时，补上关联。
      if (rec.receipt) {
        for (const appt of Object.values(this.book.data.appointments)) {
          if (appt.deviceCommandId === rec.id && !appt.commandReceipt) {
            appt.commandReceipt = rec.receipt;
          }
        }
      }
    }
  }

  /** 把一条设备事件归一化入账；业务处理全部幂等，重投/重连不产生第二份凭据。 */
  ingestEvent(station, row, boot) {
    const d = this.book.data;
    const sourceName = station === 'north' ? this.inputs.stationA?.source : this.inputs.stationB?.source;
    const factKey = `${station}:${row.key}`;
    const existing = d.facts[factKey];
    const fact = existing ?? {
      factKey, station, source: sourceName ?? station, key: row.key, kind: row.kind,
      minute: row.minute, payload: row.payload ?? {}, generations: [], firstSeen: nowIso(),
    };
    fact.generations.push({ boot, seq: row.seq, at: nowIso() });
    fact.minute = row.minute ?? fact.minute;
    fact.kind = row.kind ?? fact.kind;
    fact.payload = row.payload ?? fact.payload ?? {};
    d.facts[factKey] = fact;
    const redelivery = Boolean(existing);
    const effect = this.applyReport(station, row, fact);
    return { factKey, redelivery, effect };
  }

  applyReport(station, row, fact) {
    const p = row.payload ?? {};
    switch (row.kind) {
      case 'pointsObserved': {
        fact.tile = p.tile; fact.mount = p.mount; fact.sensor = p.sensor;
        fact.point = p.physical; fact.result = p.result;
        this.recordDefect(p.tile, p.physical, { factKey: fact.factKey, source: station, sensor: p.sensor, result: p.result, minute: row.minute });
        return { type: 'points-observed', point: pointKey(p.tile, p.physical), result: p.result };
      }
      case 'pointReport': {
        fact.tile = p.tile; fact.mount = p.mount; fact.probe = p.probe; fact.points = p.points ?? [];
        const appt = this.linkEvidenceToAppointment(fact, p.command);
        return { type: 'point-report', probe: p.probe, points: p.points, appointmentId: appt?.id ?? null };
      }
      case 'sealMount': {
        const tr = this.ensureTransportForTile(p.tile, p.mount);
        tr.receipts.pack = { key: row.key, proof: p.proof, minute: row.minute, factKey: fact.factKey };
        if (tr.status === 'created') tr.status = 'packed';
        this.book.audit(station, 'north-pack-receipt', { transportId: tr.id, proof: p.proof, key: row.key });
        return { type: 'pack-receipt', transportId: tr.id, proof: p.proof };
      }
      case 'carriedAway': {
        const tr = this.ensureTransportForTile(p.tile, p.mount);
        tr.receipts.depart = { key: row.key, proof: p.proof, minute: row.minute, factKey: fact.factKey };
        tr.status = 'departed';
        this.book.audit(station, 'north-departure-receipt', { transportId: tr.id, proof: p.proof, key: row.key });
        return { type: 'depart-receipt', transportId: tr.id, proof: p.proof };
      }
      case 'receivedSealed': {
        return this.handleReceivedSealed(station, row, fact, p);
      }
      case 'reviewDeskAvailable': {
        this.book.data.deskAvailability = { factKey: fact.factKey, spans: p.spans, probe: p.probe, minute: row.minute };
        return { type: 'desk-availability', spans: p.spans };
      }
      case 'alignmentChanged': {
        const impact = this.applyAlignment({ from: p.previous, to: p.current, minute: row.minute, source: station, key: row.key });
        return { type: 'alignment-changed', impact };
      }
      default:
        return { type: 'stored', kind: row.kind };
    }
  }

  handleReceivedSealed(station, row, fact, p) {
    const d = this.book.data;
    const tr = this.ensureTransportForTile(p.tile, p.mount);
    tr.receipts.receive = { key: row.key, proof: p.proof, minute: row.minute, factKey: fact.factKey };
    tr.status = 'received';
    const receiptId = this.plan.control?.trueDock ?? `received-${p.tile}`;
    let receipt = d.receipts[receiptId];
    let duplicate = false;
    if (!receipt) {
      receipt = {
        id: receiptId, kind: 'actual-receipt', transportId: tr.id, tile: p.tile, mount: p.mount,
        proof: p.proof, key: row.key, minute: row.minute, factKey: fact.factKey,
        count: 1, duplicateDeliveries: [], receivedAt: nowIso(),
      };
      d.receipts[receiptId] = receipt;
      d.receiptIndex[fact.factKey] = receiptId;
      d.receiptIndex[`proof:${p.proof}`] = receiptId;
      this.book.audit('south', 'actual-received', { receiptId, transportId: tr.id, proof: p.proof, key: row.key });
    } else {
      duplicate = true;
      receipt.count += 1;
      receipt.duplicateDeliveries.push({ at: nowIso(), factKey: fact.factKey, seq: row.seq, minute: row.minute, reason: '同一实收回证的重复送达/重投' });
      this.book.audit('south', 'duplicate-receipt-detected', { receiptId, transportId: tr.id, key: row.key, count: receipt.count });
    }
    return { type: 'actual-received', receiptId, transportId: tr.id, duplicate };
  }

  recordDefect(tile, point, report) {
    if (!Array.isArray(point)) return;
    const key = pointKey(tile, point);
    const d = this.book.data.defects;
    const defect = d[key] ?? { pointKey: key, tile, point: [...point], reportCount: 0, shared: false, reports: [] };
    if (!defect.reports.some(r => r.factKey === report.factKey)) {
      defect.reportCount += 1;
      defect.reports.push(report);
    }
    if (defect.reportCount > 1) defect.shared = true;
    d[key] = defect;
  }

  findTransportByTile(tile) {
    return Object.values(this.book.data.transports)
      .filter(t => t.tile === tile && !['returned', 'closed'].includes(t.status))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null;
  }

  ensureTransportForTile(tile, mount) {
    const existing = this.findTransportByTile(tile);
    if (existing) return existing;
    const id = this.plan.control?.lastTransportId ?? `T-${tile}`;
    return this.createTransport({ id, tile, mount: mount ?? this.plan.pieces?.[tile]?.mount ?? 'j1' });
  }

  linkEvidenceToAppointment(fact, commandId) {
    const appts = Object.values(this.book.data.appointments);
    let appt = commandId ? appts.find(a => a.deviceCommandId === commandId) : null;
    if (!appt) {
      appt = appts.find(a => a.plate === fact.tile && a.mount === fact.mount
        && appointmentHoldsSlot(a) && (!fact.probe || a.probe === fact.probe || a.probe === null));
    }
    if (appt) {
      if (!appt.evidenceFactKeys.includes(fact.factKey)) appt.evidenceFactKeys.push(fact.factKey);
      appt.evidenceReady = true;
      appt.lastEvidenceMinute = fact.minute ?? appt.lastEvidenceMinute ?? null;
      appt.evidence = { factKey: fact.factKey, probe: fact.probe, points: fact.points, minute: fact.minute };
      if (commandId) appt.commandReceipt = commandId;
    }
    return appt ?? null;
  }

  // ---------------------------------------------------------------- 业务办理

  createTransport({ id, tile = 'A', mount = 'j1', span = null, actor = 'north-duty' }) {
    const d = this.book.data;
    if (d.transports[id]) return d.transports[id];
    const tr = {
      id, tile, mount, epoch: this.epochOf(tile, mount),
      span: span ?? this.plan.resources?.sealedTransport ?? null,
      status: 'created', receipts: {}, createdAt: nowIso(), createdBy: actor,
    };
    d.transports[id] = tr;
    this.book.audit(actor, 'transport-started', { transportId: id, tile, mount, span: tr.span });
    return tr;
  }

  async startTransport(input) {
    const tr = this.createTransport(input);
    await this.book.persist();
    return tr;
  }

  async recordRestriction({ id, tile = 'A', mount = 'j1', epoch = 1, window = 'short', allows = ['short'],
    forbids = ['把原站边角证据/共享坏点报告当作整窗独立证明'], reason, actor = 'north-duty' }) {
    const rid = id ?? `restrict-${tile}-${window}`;
    const record = { id: rid, tile, mount, epoch, window, allows, forbids, reason: reason ?? '同一阵列坏点 A:1:1 被边角窗与整窗视野共享，短窗已签而整窗证据不足', actor, at: nowIso() };
    this.book.data.restrictions[rid] = record;
    this.book.audit(actor, 'qualification-restricted', record);
    await this.book.persist();
    return record;
  }

  async submitDeviceAction(station, verb, subject, id, { actor = 'duty' } = {}) {
    const client = this.device(station);
    let body;
    try {
      body = await client.postCommand({ id, verb, subject });
    } catch (error) {
      if (error instanceof DeviceHttpError && error.status === 409) {
        throw new DomainError('DEVICE_COMMAND_CONFLICT', `设备拒绝请求号 ${id}：${error.message}`, { station, id, verb, subject, body: error.body });
      }
      throw error;
    }
    const map = this.book.data.deviceCommands[station];
    map[id] = { ...(map[id] ?? {}), id, verb, subject, phase: body.phase ?? 'accepted', receipt: body.receipt ?? null, at: nowIso() };
    this.book.audit(actor, 'device-command-submitted', { station, id, verb, subject, phase: body.phase });
    await this.book.persist();
    return body;
  }

  /** 接收站正式办理实收（提交 receive 动作）；重复办理返回既有实收，不重建凭据。 */
  async receiveActual({ transportId = 'T13', commandId = null, actor = 'south-duty' } = {}) {
    const tr = this.book.requireTransport(transportId);
    const cmdId = commandId ?? `cmd-south-receive-${transportId}`;
    let command = null;
    if (this.clients.south) command = await this.submitDeviceAction('south', 'receive', tr.tile, cmdId, { actor });
    const existing = Object.values(this.book.data.receipts).find(r => r.transportId === transportId);
    if (existing) {
      this.book.audit(actor, 'duplicate-actual-receive-submission', { transportId, receiptId: existing.id });
      await this.book.persist();
      return { duplicate: true, receipt: existing, transport: tr, command };
    }
    return { duplicate: false, receipt: null, transport: tr, command };
  }

  epochOf(tile, mount) {
    return this.book.data.mounts[`${tile}:${mount}`]?.epoch ?? 1;
  }

  /**
   * 提交复验安排（唯一复验位排程）。正常情况下冲突直接抛 SLOT_CONFLICT 并给出可行段；
   * force=true 用于两边竞交/陈旧台账等需要先入账、再由 reconcile 去重的情形。
   */
  async arrangeReview(input) {
    const d = this.book.data;
    const plan = this.plan;
    const {
      id = null, project, plate, window = 'full', probe = null, start = null,
      duration = plan.resources?.independentReviewDuration ?? 3, actor = 'south-duty',
      commandId = null, submitCommand = true, force = false, chainKey = null,
      mount = null, kind = null, origin = 'duty-workbench', minute = null,
    } = input;
    if (!project || !plate) throw new DomainError('BAD_ARRANGEMENT', '复验安排必须给出 project 与 plate');
    const piece = plan.pieces?.[plate];
    if (!piece) throw new DomainError('UNKNOWN_PLATE', `资料中没有片 ${plate}`, { plate });
    const mountId = mount ?? piece.mount ?? 'unknown';
    if (id && d.appointments[id]) return d.appointments[id];

    const spans = plan.resources?.southReview ?? [[9, 12], [14, 18]];
    const active = Object.values(d.appointments);
    let intervalStart = start;
    let slots = findBookingSlots(spans, duration, active, start);
    if (start == null) {
      slots = findBookingSlots(spans, duration, active, null);
      if (slots.length) intervalStart = slots[0].start;
    }
    let interval;
    if (intervalStart == null || slots.length === 0) {
      const requested = start != null ? { start: Number(start), end: Number(start) + duration } : null;
      const holders = requested
        ? active.filter(a => appointmentHoldsSlot(a) && intervalOverlaps(requested, { start: a.start, end: a.end }))
        : active.filter(appointmentHoldsSlot);
      const alternatives = findBookingSlots(spans, duration, active, null);
      if (!force) {
        this.enqueueQueue({ project, plate, wantedStart: start, duration, reason: `唯一复验位冲突：${holders.map(h => `${h.id}@${h.start}-${h.end}`).join('、') || '时段不开放'}`, actor });
        await this.book.persist();
        throw new DomainError('SLOT_CONFLICT',
          `复验位在 ${start ?? '任意'} 时段不可用；${holders.length ? '被 ' + holders.map(h => `${h.project}/${h.plate} ${h.start}-${h.end}`).join('、') + ' 占用' : '没有匹配的开放时段'}`,
          { resource: RESOURCE_REVIEW_SLOT, holders, alternatives: alternatives.slice(0, 6), requested, queue: d.queue[d.queue.length - 1] });
      }
      interval = requested ?? { start: spans[0][0], end: spans[0][0] + duration };
    } else {
      const chosen = slots.find(s => s.start === intervalStart) ?? slots[0];
      interval = { start: chosen.start, end: chosen.end };
    }

    const seq = ++d.counters.appointment;
    const apptId = id ?? `appt-${plate}-${seq}`;
    const appt = {
      id: apptId, project, kind: kind ?? (probe === plan.resources?.alternateCenterProbe ? 'combined-center' : 'independent'),
      plate, mount: mountId, epoch: this.epochOf(plate, mountId), window, probe,
      resource: RESOURCE_REVIEW_SLOT, start: interval.start, end: interval.end, duration,
      status: 'arranged', actor, origin, createdAt: nowIso(), minute,
      deviceCommandId: null, evidenceFactKeys: [], evidenceReady: false,
      chainKey: chainKey ?? `${project}:${plate}:${mountId}`,
      identityUnknown: mountId === 'unknown', forced: Boolean(force),
      scopeCoords: kind === 'combined-center' || probe === plan.resources?.alternateCenterProbe
        ? (plan.resources?.probeCoverage?.[probe] ?? null)
        : (plan.views?.[window] ?? null),
    };
    d.appointments[apptId] = appt;
    this.book.audit(actor, 'review-arranged', { id: apptId, project, plate, mount: mountId, window, probe, interval, force: appt.forced });
    for (const q of d.queue) {
      if (q.project === project && q.plate === plate && q.status === 'queued') {
        q.status = 'promoted';
        q.promotedAppointmentId = apptId;
      }
    }

    if (submitCommand && this.clients.south) {
      const verb = input.verb ?? (appt.kind === 'combined-center' ? 'center' : 'full-review');
      const cmdId = commandId ?? `cmd-${apptId}`;
      const body = await this.submitDeviceAction('south', verb, plate, cmdId, { actor });
      appt.deviceCommandId = cmdId;
      appt.commandPhase = body.phase ?? 'accepted';
    }
    await this.book.persist();
    return appt;
  }

  enqueueQueue({ project, plate, wantedStart, duration, reason, actor = 'duty' }) {
    const d = this.book.data;
    const existing = d.queue.find(q => q.project === project && q.plate === plate && q.status === 'queued');
    if (existing) return existing;
    const id = `queue-${++d.counters.queue}`;
    const item = { id, project, plate, wantedStart: wantedStart ?? null, duration, reason, status: 'queued', actor, enqueuedAt: nowIso() };
    d.queue.push(item);
    this.book.audit(actor, 'review-queued', item);
    return item;
  }

  async markArrival({ appointmentId, minute = null, actor = 'south-duty' }) {
    const appt = this.book.requireAppointment(appointmentId);
    if (['completed', 'withdrawn', 'merged'].includes(appt.status)) {
      throw new DomainError('APPOINTMENT_CLOSED', `安排 ${appointmentId} 已 ${appt.status}，不能登记实到`);
    }
    appt.status = 'arrived';
    appt.arrivedMinute = minute ?? appt.start;
    appt.arrivedAt = nowIso();
    this.book.audit(actor, 'review-arrived', { appointmentId, minute: appt.arrivedMinute });
    await this.book.persist();
    return appt;
  }

  async withdrawReview({ appointmentId, reason, actor = 'south-duty' }) {
    const appt = this.book.requireAppointment(appointmentId);
    if (!appointmentHoldsSlot(appt)) {
      throw new DomainError('APPOINTMENT_NOT_ACTIVE', `安排 ${appointmentId} 当前状态 ${appt.status}，不能中途撤回`);
    }
    appt.status = 'withdrawn';
    appt.withdrawnAt = nowIso();
    appt.withdrawReason = reason ?? '值班人员中途撤回';
    this.book.audit(actor, 'review-withdrawn', { appointmentId, reason: appt.withdrawReason, releasedInterval: `${appt.start}-${appt.end}` });
    await this.book.persist();
    return appt;
  }

  async rescheduleReview({ appointmentId, start, actor = 'south-duty' }) {
    const d = this.book.data;
    const appt = this.book.requireAppointment(appointmentId);
    if (!appointmentHoldsSlot(appt)) throw new DomainError('APPOINTMENT_NOT_ACTIVE', `安排 ${appointmentId} 已结束`);
    const spans = this.plan.resources?.southReview ?? [[9, 12], [14, 18]];
    const others = Object.values(d.appointments).filter(a => a.id !== appt.id);
    const slots = findBookingSlots(spans, appt.duration, others, Number(start));
    if (slots.length === 0) {
      const requested = { start: Number(start), end: Number(start) + appt.duration };
      const holders = others.filter(a => appointmentHoldsSlot(a) && intervalOverlaps(requested, { start: a.start, end: a.end }));
      throw new DomainError('SLOT_CONFLICT', `改约到 ${start} 失败：仍有工位占用`, { holders, alternatives: findBookingSlots(spans, appt.duration, others, null).slice(0, 6) });
    }
    const chosen = slots[0];
    const old = `${appt.start}-${appt.end}`;
    appt.start = chosen.start; appt.end = chosen.end;
    this.book.audit(actor, 'review-rescheduled', { appointmentId, from: old, to: `${appt.start}-${appt.end}` });
    await this.book.persist();
    return appt;
  }

  async confirmPlateIdentity({ plate, mount, orientation = null, actor = 'duty' }) {
    const piece = this.plan.pieces?.[plate];
    if (!piece) throw new DomainError('UNKNOWN_PLATE', `没有片 ${plate}`);
    piece.mount = mount;
    if (orientation != null) piece.orientation = String(orientation);
    this.book.data.mounts[`${plate}:${mount}`] ??= { tile: plate, mount, epoch: 1, status: 'active', orientation: String(orientation ?? piece.orientation ?? null), location: piece.location ?? null, firstMinute: null, lastMinute: null };
    for (const appt of Object.values(this.book.data.appointments)) {
      if (appt.plate === plate) { appt.mount = mount; appt.identityUnknown = false; }
    }
    this.book.audit(actor, 'plate-identity-confirmed', { plate, mount, orientation });
    await this.book.persist();
    return piece;
  }

  assessAppointment(appt) {
    const facts = (appt.evidenceFactKeys ?? []).map(k => this.book.data.facts[k]).filter(Boolean);
    const chain = facts.map(f => ({
      factKey: f.factKey, source: f.station, key: f.key, kind: f.kind,
      tile: f.tile ?? appt.plate, mount: f.mount ?? appt.mount, epoch: f.epoch ?? appt.epoch,
      points: f.points, point: f.point, result: f.result, probe: f.probe,
    }));
    const coords = appt.scopeCoords ?? this.plan.views?.[appt.window];
    return verifyWindowChain({
      tile: appt.plate, mount: appt.mount, epoch: appt.epoch,
      windowName: appt.window, views: { [appt.window]: coords ?? this.plan.views?.[appt.window] ?? [] },
      chainEvidence: chain, knownDefects: this.book.data.defects,
    });
  }

  /** 复验闭环：证据覆盖达标才签票/释放工位；中心补测只确认补测段，组合票另签。 */
  async finishReview({ appointmentId, actor = 'south-duty' }) {
    const appt = this.book.requireAppointment(appointmentId);
    if (appt.status === 'completed') return { appt, ticket: this.book.data.tickets[appt.ticketId] ?? null, reused: true };
    const verdict = this.assessAppointment(appt);
    appt.verdict = verdict;
    if (!verdict.complete) {
      throw new DomainError('REVIEW_NOT_COMPLETE', `复验 ${appointmentId} 证据未覆盖全部坐标`, { verdict });
    }
    if (appt.identityUnknown) {
      throw new DomainError('IDENTITY_UNKNOWN', `片 ${appt.plate} 来源/装位不明，先确认身份或办理退回，不能签发资格`, { appointmentId });
    }
    appt.status = 'completed';
    appt.completedAt = nowIso();
    appt.releasedAt = nowIso(); // 工位占用随完成真正释放
    let ticket = null;
    if (appt.kind !== 'combined-center') {
      const ticketId = `full-${appt.plate}-${appt.mount}`;
      ticket = this.book.data.tickets[ticketId] ?? {
        id: ticketId, kind: 'independent', tile: appt.plate, mount: appt.mount, epoch: appt.epoch,
        window: appt.window, status: 'effective', issuedMinute: appt.lastEvidenceMinute ?? appt.start,
        issuedAt: nowIso(),
        basis: { appointmentId: appt.id, evidenceFactKeys: appt.evidenceFactKeys, probe: appt.probe, sharedDedup: verdict.sharedDedup },
        note: '接收站真正独立备用片的独立校准资格',
      };
      ticket.status = 'effective';
      this.book.data.tickets[ticketId] = ticket;
      appt.ticketId = ticketId;
      this.book.audit(actor, 'independent-ticket-issued', { ticketId, appointmentId, plate: appt.plate, mount: appt.mount });
    } else {
      this.book.audit(actor, 'center-supplement-completed', { appointmentId, probe: appt.probe, covers: appt.scopeCoords });
    }
    await this.book.persist();
    return { appt, ticket };
  }

  /** 保留装位关系的组合签票：corner 旧票 + T13 进出回证 + p-center 同装位补测。 */
  async signCombined({ transportId = 'T13', centerAppointmentId = null, actor = 'duty-clerk' } = {}) {
    const d = this.book.data;
    const tr = this.book.requireTransport(transportId);
    const centerId = centerAppointmentId
      ?? Object.values(d.appointments).find(a => a.kind === 'combined-center' && a.transportId === transportId)?.id
      ?? Object.values(d.appointments).find(a => a.kind === 'combined-center' && a.plate === tr.tile)?.id;
    if (!centerId) throw new DomainError('CENTER_APPOINTMENT_MISSING', '找不到 A 原片的保装位中心补测安排');
    const centerAppt = this.book.requireAppointment(centerId);
    if (centerAppt.status !== 'completed') {
      // 允许用已落账 verdict 直接评估，但要求先闭环
      const verdict = this.assessAppointment(centerAppt);
      if (!verdict.complete) throw new DomainError('CENTER_NOT_READY', '中心补测尚未完成或证据不足', { verdict });
      centerAppt.verdict = verdict;
      centerAppt.status = 'completed';
      centerAppt.releasedAt = nowIso();
    }
    const corner = d.tickets.corner;
    if (!corner) throw new DomainError('CORNER_TICKET_MISSING', '旧边角票 corner 不在值班簿');
    const cornerFacts = (corner.basis.evidenceFactKeys ?? []).map(k => d.facts[k]).filter(Boolean);
    const cornerVerdict = verifyWindowChain({
      tile: corner.tile, mount: corner.mount, epoch: corner.epoch ?? 1, windowName: 'short',
      views: this.plan.views, chainEvidence: cornerFacts.map(f => ({ factKey: f.factKey, tile: f.tile, mount: f.mount, epoch: f.epoch, point: f.point, result: f.result })),
      knownDefects: d.defects,
    });
    const receipts = {
      pack: Boolean(tr.receipts.pack), depart: Boolean(tr.receipts.depart), receive: Boolean(tr.receipts.receive),
    };
    const sameMount = corner.tile === tr.tile && corner.mount === tr.mount
      && corner.mount === centerAppt.mount && (corner.epoch ?? 1) === (tr.epoch ?? 1) && (centerAppt.epoch ?? 1) === (tr.epoch ?? 1);
    const mountState = d.mounts[`${tr.tile}:${tr.mount}`];
    const alignmentOpen = mountState?.status !== 'superseded';
    const evaluation = evaluateCombinedContinuation({
      tile: tr.tile, cornerTicket: corner, cornerVerdict, centerVerdict: centerAppt.verdict ?? this.assessAppointment(centerAppt),
      views: this.plan.views, receipts, sameMount, alignmentOpen,
      alternateProbe: this.plan.resources?.alternateCenterProbe, centerProbe: centerAppt.probe,
    });
    if (!evaluation.signable) {
      throw new DomainError('COMBINED_NOT_SIGNABLE', '保留装位关系的组合接续当前不能签：' + evaluation.problems[0]?.message, { evaluation });
    }
    const ticketId = `full-${tr.tile}-${tr.mount}-combined`;
    let ticket = d.tickets[ticketId];
    if (ticket && ticket.status === 'effective') return { ticket, evaluation, reused: true };
    ticket = {
      id: ticketId, kind: 'combined', tile: tr.tile, mount: tr.mount, epoch: tr.epoch ?? 1, window: 'full',
      status: 'effective', issuedMinute: centerAppt.lastEvidenceMinute ?? null, issuedAt: nowIso(),
      basis: {
        dependsOnTickets: ['corner'], appointmentId: centerAppt.id, transportId: tr.id,
        evidenceFactKeys: [...new Set([...(corner.basis.evidenceFactKeys ?? []), ...(centerAppt.evidenceFactKeys ?? [])])],
        receipts: tr.receipts, sharedDedup: evaluation.advisories.filter(a => a.code === 'SHARED_BAD_POINT_DEDUP'),
        advisories: evaluation.advisories,
      },
      note: '同次装位 j1 下原边角短窗 + p-center 中心补测的组合整窗资格；共享坏点按物理点去重。',
    };
    d.tickets[ticketId] = ticket;
    centerAppt.transportId = tr.id;
    this.book.audit(actor, 'combined-qualification-signed', { ticketId, transportId: tr.id, centerAppointmentId: centerAppt.id, advisories: evaluation.advisories });
    await this.book.persist();
    return { ticket, evaluation };
  }

  async assignReadWindow({ use, ticketId, actor = 'duty-clerk', note = null }) {
    const d = this.book.data;
    const ticket = this.book.requireTicket(ticketId);
    if (ticket.status !== 'effective') {
      throw new DomainError('TICKET_NOT_EFFECTIVE', `票 ${ticketId} 状态为 ${ticket.status}，不能交给真正使用的读窗；请改派有效票或在新装位复验`, { ticket });
    }
    const prev = d.uses[use];
    const readback = { ticket: ticket.id, tile: ticket.tile, mount: ticket.mount, window: ticket.window };
    const assignment = {
      use, ticketId: ticket.id, tile: ticket.tile, mount: ticket.mount, epoch: ticket.epoch ?? 1,
      window: ticket.window, readback, since: nowIso(), note,
      history: [...(prev?.history ?? []), { ticketId: ticket.id, at: nowIso(), reason: note ?? '读窗改派' }],
    };
    d.uses[use] = assignment;
    // 接收端值班簿的 readback 字段就是下游真正读窗使用的四元组。
    d.readback = { ...readback };
    this.book.audit(actor, 'read-window-assigned', { use, ticketId, readback, note });
    await this.book.persist();
    return assignment;
  }

  /** 接线/定标实际变更（也可供值班员手工登记）。 */
  async recordAlignment({ tile, from, to, minute = null, source = 'manual', key = `manual-${Date.now()}`, actor = 'duty-clerk' }) {
    const impact = this.applyAlignment({ tile, from, to, minute, source, key });
    this.book.audit(actor, 'alignment-recorded', { tile, from, to, minute, source, key, impact: { invalidated: impact.invalidatedTickets, affected: impact.affectedUsers.length } });
    await this.book.persist();
    return impact;
  }

  applyAlignment({ tile, from, to, minute = null, source = 'field', key = null }) {
    const d = this.book.data;
    const dedupKey = `${source}:${key ?? `${from}->${to}`}`;
    if (d.alignments.some(a => a.dedupKey === dedupKey)) return d.alignments.find(a => a.dedupKey === dedupKey).impact;
    // 设备报告可能不带 tile：用资料里的片-装位对应关系补齐（j1 只属于 A）。
    let resolvedTile = tile;
    if (!resolvedTile) {
      const hit = Object.entries(this.plan.pieces ?? {}).find(([, piece]) => piece.mount === from);
      resolvedTile = hit?.[0] ?? 'A';
    }
    const oldMountKey = `${resolvedTile}:${from}`;
    const oldState = d.mounts[oldMountKey] ?? { tile: resolvedTile, mount: from, epoch: 1, status: 'active' };
    const epochFrom = oldState.epoch ?? 1;
    oldState.status = 'superseded';
    oldState.lastMinute = minute;
    d.mounts[oldMountKey] = oldState;
    d.mounts[`${resolvedTile}:${to}`] = d.mounts[`${resolvedTile}:${to}`] ?? {
      tile: resolvedTile, mount: to, epoch: 1, status: 'active', orientation: null, location: oldState.location ?? null,
      firstMinute: minute, lastMinute: null, replacedFrom: from,
    };
    const impact = affectedByAlignmentChange(d, { tile: resolvedTile, mount: from, epoch: epochFrom });
    for (const id of impact.invalidatedTickets) {
      const t = d.tickets[id];
      t.status = 'superseded';
      t.supersededAt = nowIso();
      t.supersededBy = { mount: to, minute, source, key };
    }
    const record = {
      id: `align-${d.alignments.length + 1}`, dedupKey, tile: resolvedTile, fromMount: from, toMount: to,
      epochFrom, minute, source, key, at: nowIso(), impact,
    };
    d.alignments.push(record);
    this.book.audit(source, 'alignment-changed', { ...record, impact: undefined, invalidatedTickets: impact.invalidatedTickets, affectedUsers: impact.affectedUsers });
    d.lastAlignmentImpact = impact;
    return impact;
  }

  recordPlanEvent(event) {
    const [minute, kind, ...args] = event;
    this.book.data.planEventLog.push({ minute, kind, args, at: nowIso() });
    this.book.audit('plan', 'plan-event', { minute, kind, args });
  }

  /** 退回片：关闭转运/未完成安排，废止依赖该装位的有效衍生资格；旧凭条与另一站有效使用权保留。 */
  async returnPlate({ tile, reason, actor = 'duty-clerk', to = null }) {
    const d = this.book.data;
    const returns = d.returns ??= [];
    const id = `return-${tile}-${++d.counters.return}`;
    const transport = this.findTransportByTile(tile);
    if (transport) {
      transport.status = 'returned';
      transport.returnedAt = nowIso();
      transport.returnReason = reason;
    }
    const cancelled = [];
    for (const appt of Object.values(d.appointments)) {
      if (appt.plate === tile && appointmentHoldsSlot(appt)) {
        appt.status = 'withdrawn';
        appt.withdrawnAt = nowIso();
        appt.withdrawReason = `退片：${reason}`;
        cancelled.push(appt.id);
      }
    }
    const revokedTickets = [];
    for (const ticket of Object.values(d.tickets)) {
      if (ticket.tile === tile && ticket.kind !== 'original' && ticket.status === 'effective') {
        ticket.status = 'revoked';
        ticket.revokedAt = nowIso();
        ticket.revokeReason = `退片：${reason}`;
        revokedTickets.push(ticket.id);
      }
    }
    // 读窗/用途指派若指向被废止的票，标记失效；当前 readback 回退到保留的旧边角凭条，
    // 由值班员改派到其他有效票（如 U 独立票），不能继续把已退回片的资格交给读窗。
    for (const assignment of Object.values(d.uses)) {
      if (revokedTickets.includes(assignment.ticketId)) assignment.status = 'revoked';
    }
    let readbackReverted = null;
    if (d.readback && revokedTickets.includes(d.readback.ticket)) {
      const corner = d.tickets.corner;
      d.readback = corner && corner.status === 'effective'
        ? { ticket: corner.id, tile: corner.tile, mount: corner.mount, window: corner.window }
        : null;
      readbackReverted = d.readback;
      this.book.audit(actor, 'readback-reverted-after-return', { tile, readback: d.readback });
    }
    for (const q of d.queue) if (q.plate === tile && q.status === 'queued') q.status = 'closed';
    const record = { id, tile, reason, to, actor, at: nowIso(), transportId: transport?.id ?? null, cancelledAppointments: cancelled, revokedTickets, readbackReverted };
    returns.push(record);
    this.book.audit(actor, 'plate-returned', record);
    await this.book.persist();
    return record;
  }

  queryTicket(id) {
    const ticket = this.book.requireTicket(id);
    const mountState = this.book.data.mounts[`${ticket.tile}:${ticket.mount}`] ?? null;
    const newMount = Object.values(this.book.data.mounts).find(m => m.tile === ticket.tile && m.replacedFrom === ticket.mount);
    const interpretation = mountState?.status === 'superseded'
      ? `旧票 ${id} 是 ${ticket.tile} 在 ${ticket.mount}#e${ticket.epoch ?? 1} 下已签的 ${ticket.window} 凭条，历史效力保留；该装位已在定标变更后废止${newMount ? `（实际改为 ${newMount.mount}）` : ''}，不得把这张旧票解释成整窗，也不得套用到新装位。`
      : `票 ${id} 的适用范围就是 ${ticket.tile}/${ticket.mount}/${ticket.window}；按已签窗型和装位查询，更换定标后也不得把旧票解释成整窗或其他窗型。`;
    return {
      ticket: ticket.id, tile: ticket.tile, mount: ticket.mount, epoch: ticket.epoch ?? 1, window: ticket.window,
      kind: ticket.kind, status: ticket.status,
      signedScope: { window: ticket.window, coords: this.plan.views?.[ticket.window] ?? null },
      currentMount: mountState ? { mount: mountState.mount, status: mountState.status } : null,
      interpretation,
      dependency: traceDependencies(ticket, this.book.data),
    };
  }

  queryUse(project) {
    const assignment = this.book.data.uses[project] ?? null;
    if (!assignment) return { use: project, assigned: false, options: this.board().options?.find(o => o.project === project) ?? null };
    const ticket = this.book.data.tickets[assignment.ticketId];
    return { use: project, assigned: true, readback: assignment.readback, assignment, ticket,
      mountState: this.book.data.mounts[`${ticket?.tile}:${ticket?.mount}`] ?? null,
      dependency: ticket ? traceDependencies(ticket, this.book.data) : null };
  }

  traceTicket(id) {
    const ticket = this.book.requireTicket(id);
    return { ticket, graph: traceDependencies(ticket, this.book.data),
      impact: this.book.data.lastAlignmentImpact ?? null };
  }

  /**
   * 重连恢复：追新代次事件、用持久依赖图与设备命令回证确认每张票/安排对应的装位，
   * 闭环已证实的复验并释放工位，合并同链重复预约，报告仍占用者与碰撞。
   */
  async reconcile() {
    const synced = await this.sync();
    const report = { synced, completed: [], issuedTickets: [], merged: [], collisions: [], released: [], stillHeld: [], problems: [] };

    for (const appt of Object.values(this.book.data.appointments)) {
      if (!appointmentHoldsSlot(appt)) continue;
      const verdict = this.safeAssess(appt);
      if (verdict?.complete && !appt.identityUnknown) {
        try {
          const r = await this.finishReview({ appointmentId: appt.id, actor: 'reconnect-reconcile' });
          report.completed.push(appt.id);
          if (r.ticket) report.issuedTickets.push(r.ticket.id);
          report.released.push(appt.id);
        } catch (error) {
          report.problems.push({ appointmentId: appt.id, code: error.code ?? 'RECONCILE_ERROR', message: error.message });
        }
      }
    }

    const groups = detectSlotCollisions(Object.values(this.book.data.appointments));
    for (const group of groups) {
      report.collisions.push(group.map(a => a.id));
      const chainGroups = new Map();
      for (const a of group) {
        const key = a.chainKey ?? `${a.plate}:${a.mount}`;
        if (!chainGroups.has(key)) chainGroups.set(key, []);
        chainGroups.get(key).push(a);
      }
      for (const [chainKey, members] of chainGroups) {
        if (members.length < 2) continue; // 跨链真碰撞：只报告，不擅自合并业务工作
        const keeper = members.sort((a, b) => {
          const ea = this.book.data.appointments[a.id]?.evidenceFactKeys?.length ?? 0;
          const eb = this.book.data.appointments[b.id]?.evidenceFactKeys?.length ?? 0;
          if (eb !== ea) return eb - ea;
          return a.start - b.start;
        })[0];
        for (const member of members.filter(a => a.id !== keeper.id)) {
          const appt = this.book.requireAppointment(member.id);
          appt.status = 'merged';
          appt.mergedInto = keeper.id;
          appt.mergedAt = nowIso();
          this.book.audit('reconnect', 'collision-merged', { chainKey, merged: appt.id, into: keeper.id });
          report.merged.push({ merged: appt.id, into: keeper.id, chainKey });
        }
      }
    }
    report.stillHeld = Object.values(this.book.data.appointments).filter(appointmentHoldsSlot).map(a => ({
      id: a.id, project: a.project, plate: a.plate, start: a.start, end: a.end, status: a.status,
    }));
    await this.book.persist();
    return report;
  }

  safeAssess(appt) {
    try { return this.assessAppointment(appt); } catch { return null; }
  }

  // ---------------------------------------------------------------- 值班总览

  board() {
    const d = this.book.data;
    const plan = this.plan;
    const slot = reviewSlotStatus(d, plan.resources?.southReview ?? [[9, 12], [14, 18]]);
    const collisions = detectSlotCollisions(Object.values(d.appointments));
    // southDock 在资料里是单个区间 [13,14]，southReview 是区间列表；统一成区间列表。
    const rawDock = plan.resources?.southDock ?? [13, 14];
    const dockSpans = Array.isArray(rawDock[0]) ? rawDock : [rawDock];

    const tickets = Object.values(d.tickets).map(t => ({
      id: t.id, kind: t.kind, tile: t.tile, mount: t.mount, epoch: t.epoch ?? 1, window: t.window,
      status: t.status, issuedMinute: t.issuedMinute ?? null,
      mountStatus: d.mounts[`${t.tile}:${t.mount}`]?.status ?? 'unknown',
      dependsOn: t.basis?.dependsOnTickets ?? [],
      appointmentId: t.basis?.appointmentId ?? null, transportId: t.basis?.transportId ?? null,
      note: t.note ?? null,
    }));

    const uses = Object.entries(d.uses).map(([use, a]) => ({ use, ...a }));
    const rawTransports = Object.values(d.transports);
    const transports = rawTransports.map(tr => ({
      id: tr.id, tile: tr.tile, mount: tr.mount, span: tr.span, status: tr.status,
      checklist: {
        pack: tr.receipts.pack ? { proof: tr.receipts.pack.proof, key: tr.receipts.pack.key, minute: tr.receipts.pack.minute } : null,
        depart: tr.receipts.depart ? { proof: tr.receipts.depart.proof, key: tr.receipts.depart.key, minute: tr.receipts.depart.minute } : null,
        receive: tr.receipts.receive ? { proof: tr.receipts.receive.proof, key: tr.receipts.receive.key, minute: tr.receipts.receive.minute } : null,
      },
    }));

    const continuations = rawTransports.map(tr => this.continuationView(tr));

    const options = this.buildOptions();

    const timeline = (plan.events ?? []).map(([minute, kind, ...args]) => {
      let observed = false;
      let detail = null;
      if (kind === 'issue' && args[0] === 'corner') observed = Boolean(d.tickets.corner);
      if (kind === 'ask' && args[0] === 'full') observed = Object.values(d.tickets).some(t => t.window === 'full');
      if (kind === 'ask' && args[0] === 'checkV') observed = d.queue.some(q => q.project === 'checkV') || Object.values(d.appointments).some(a => a.project === 'checkV');
      if (kind === 'transportAvailable') observed = Boolean(d.transports[plan.control?.lastTransportId ?? 'T13']);
      if (kind === 'southDockOpen') observed = Boolean(Object.values(d.receipts).length);
      if (kind === 'queryUse' && args[0] === 'full') observed = Boolean(d.uses.full);
      if (kind === 'changeAlignment') {
        const ch = d.alignments.find(a => a.fromMount === args[0]);
        observed = Boolean(ch); detail = ch ? { from: ch.fromMount, to: ch.toMount } : null;
      }
      return { minute, kind, args, observed, detail };
    });

    return {
      generatedAt: nowIso(),
      consumer: d.consumer, readbackFields: d.readbackFields, readback: d.readback, contract: d.contract,
      reviewSlot: slot,
      dock: { resource: RESOURCE_DOCK, spans: dockSpans },
      tickets, uses, transports, continuations, options,
      restrictions: Object.values(d.restrictions),
      appointments: Object.values(d.appointments).map(a => ({
        id: a.id, project: a.project, kind: a.kind, plate: a.plate, mount: a.mount, window: a.window,
        probe: a.probe, start: a.start, end: a.end, status: a.status, actor: a.actor, origin: a.origin,
        identityUnknown: a.identityUnknown, forced: a.forced, evidenceReady: a.evidenceReady,
        ticketId: a.ticketId ?? null, mergedInto: a.mergedInto ?? null,
        arrivedMinute: a.arrivedMinute ?? null, withdrawReason: a.withdrawReason ?? null,
        evidence: a.evidence ?? null, verdictComplete: a.verdict?.complete ?? null,
      })),
      queue: d.queue,
      alignments: d.alignments.map(a => ({ id: a.id, tile: a.tile, from: a.fromMount, to: a.toMount, minute: a.minute, source: a.source, invalidated: a.impact.invalidatedTickets, affectedCount: a.impact.affectedUsers.length })),
      collisions,
      receipts: Object.values(d.receipts),
      auditTail: d.audit.slice(-25).reverse(),
      timeline,
      controls: plan.control ?? null,
    };
  }

  continuationView(tr) {
    const d = this.book.data;
    const centerAppt = Object.values(d.appointments).find(a => a.kind === 'combined-center' && (a.transportId === tr.id || a.plate === tr.tile));
    const corner = d.tickets.corner;
    const centerVerdict = centerAppt?.verdict ?? null;
    const evaluation = (corner && centerAppt) ? evaluateCombinedContinuation({
      tile: tr.tile, cornerTicket: corner,
      cornerVerdict: corner ? this.safeAssess({ ...this.fakeApptForCorner(corner) }) : null,
      centerVerdict, views: this.plan.views,
      receipts: { pack: Boolean(tr.receipts.pack), depart: Boolean(tr.receipts.depart), receive: Boolean(tr.receipts.receive) },
      sameMount: corner?.mount === tr.mount && centerAppt?.mount === tr.mount,
      alignmentOpen: d.mounts[`${tr.tile}:${tr.mount}`]?.status !== 'superseded',
      alternateProbe: this.plan.resources?.alternateCenterProbe, centerProbe: centerAppt?.probe,
    }) : null;
    const signedTicket = d.tickets[`full-${tr.tile}-${tr.mount}-combined`] ?? null;
    return {
      transportId: tr.id, tile: tr.tile, mount: tr.mount, scope: 'corner(short@j1) + p-center 补测 -> full@j1 组合',
      checklist: {
        northPack: Boolean(tr.receipts.pack), northDepart: Boolean(tr.receipts.depart), southReceive: Boolean(tr.receipts.receive),
        cornerEffective: corner?.status === 'effective', centerCompleted: centerAppt?.status === 'completed',
        mountPreserved: corner?.mount === tr.mount && centerAppt?.mount === tr.mount,
      },
      signable: Boolean(evaluation?.signable && !signedTicket),
      signed: signedTicket ? { id: signedTicket.id, status: signedTicket.status } : null,
      problems: evaluation?.problems ?? [], advisories: evaluation?.advisories ?? [],
      centerAppointmentId: centerAppt?.id ?? null,
    };
  }

  fakeApptForCorner(corner) {
    return { id: 'corner-assess', plate: corner.tile, mount: corner.mount, epoch: corner.epoch ?? 1, window: 'short', scopeCoords: this.plan.views.short, evidenceFactKeys: corner.basis.evidenceFactKeys };
  }

  buildOptions() {
    const d = this.book.data;
    const has = id => Boolean(d.tickets[id]);
    const uTicket = d.tickets['full-U-j2'];
    const combined = d.tickets['full-A-j1-combined'];
    const uAppt = Object.values(d.appointments).find(a => a.plate === 'U');
    const vQueue = d.queue.find(q => q.plate === 'V' && q.status === 'queued');
    return [
      {
        project: 'corner', label: '原站边角短窗（旧票 corner/A/j1/short）', plate: 'A',
        state: d.tickets.corner?.status === 'effective' ? 'already-signed-effective' : 'missing',
        selectable: ['继续按旧边角凭条完成原站手上工作（due 22）', '办理资格限制：A 不得仅凭原边角/共享坏点报告签整窗'],
        actions: ['restrict', 'query-ticket:corner'],
        note: '送出不等于释放旧站占用；旧边角凭条与原站已生效使用权保留。',
      },
      {
        project: 'full', track: 'U-independent', label: '接收站用真正独立备用片 U 开整窗线', plate: 'U',
        state: uTicket ? uTicket.status : (uAppt ? uAppt.status : 'not-arranged'),
        selectable: uTicket ? ['U 独立整窗资格已生效，可交给读窗'] : ['预约唯一复验位 9–12（duration 3，独立探头）', '登记实到、提交打点、闭环签独立整窗并交读窗'],
        actions: ['arrange:U@9-12', 'arrive', 'finish', 'assign-read:full'],
        occupiesSlot: uAppt ? { id: uAppt.id, interval: `${uAppt.start}-${uAppt.end}`, status: uAppt.status } : null,
      },
      {
        project: 'full', track: 'A-combined', label: '原片 A 保装位 j1 组合接续（边角 + p-center 中心）', plate: 'A',
        state: combined ? combined.status : 'awaiting-receipts-and-center',
        selectable: ['原站封装/离场回证 + 南站实收', '14–18 安排 p-center 中心补测（duration 3，不复用共同坏点）', '保留装位关系签组合整窗并交给读窗'],
        actions: ['transport-start:T13', 'device-command:pack/dispatch/receive', 'arrange:A-center@14-17', 'sign-combined', 'assign-read:full'],
        note: '组合票依赖 corner 与同次装位；j1 被 changeAlignment 废止时可追到全部受影响使用者。',
      },
      {
        project: 'checkV', label: '来源不明片 V 的首次复验', plate: 'V',
        state: vQueue ? 'queued' : (Object.values(d.appointments).some(a => a.plate === 'V') ? 'arranged' : 'waiting-identity-and-slot'),
        selectable: ['9–12 首验位被 U 占用时进入排队', '错过首段后改约 14–18；身份/装位未确认前不能签资格', '可中途撤回或退回来源'],
        actions: ['arrange:V@9-12', 'reschedule', 'withdraw', 'return:V', 'confirm-identity'],
        queue: vQueue ?? null,
      },
    ];
  }
}
