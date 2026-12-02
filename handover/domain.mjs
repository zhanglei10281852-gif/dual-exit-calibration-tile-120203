// 双出口基准片接续工具 —— 纯领域规则（无 IO、无依赖，便于单测与复用）。
//
// 术语：
//  - 片 tile：A（借调的方格基准片）、U（接收站独立备用片）、V（来源不明片）
//  - 装位 mount：片在工位上的实际安装/定标关系，如 j1；换接线/改定标会产生新的装位代次
//  - 装位代次 mount epoch：同一 mount 标签在一次未被废止的定标期间内的编号
//  - 窗 window：short（原站边角窗）/ full（接收站整窗），坐标为 0 开始的网格坐标
//  - 物理坏点 pointKey：`${tile}:${row}:${col}`，同一物理坏点的多份报告只算一个坏点

export const RESOURCE_REVIEW_SLOT = 'south-review-slot';
export const RESOURCE_DOCK = 'south-dock';

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const pointKey = (tile, point) => `${tile}:${point[0]}:${point[1]}`;
export const samePoint = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];

/**
 * 网格坐标旋转（顺时针，n 为网格边长）。资料中的打点坐标已是 0 开始的网格坐标；
 * 只有当上报明确处于传感器坐标系、且片有 orientation 时才需要先映射。
 */
export function rotateGridPoint([row, col], orientationDeg, size = 2) {
  const deg = ((Number(orientationDeg) % 360) + 360) % 360;
  if (deg === 0) return [row, col];
  if (deg === 90) return [col, size - 1 - row];
  if (deg === 180) return [size - 1 - row, size - 1 - col];
  if (deg === 270) return [size - 1 - col, row];
  throw new DomainError('BAD_ORIENTATION', `不支持的旋转角：${orientationDeg}`);
}

export function intervalOverlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

/** 预约是否仍占用唯一复验位。completed/withdrawn/merged/released 不再占用。 */
export function appointmentHoldsSlot(appt) {
  return ['arranged', 'arrived', 'evidence-ready', 'reconnect-hold'].includes(appt.status);
}

/**
 * 在资源时段 spans（闭区间端点的分钟对，如 [9,12]）内为 duration 分钟的预约找不冲突起点。
 * requestedStart 给定时只评估该起点；否则枚举所有整点起点，返回全部可行解。
 */
export function findBookingSlots(spans, duration, occupied = [], requestedStart = null) {
  const dur = Number(duration);
  if (!Number.isSafeInteger(dur) || dur <= 0) {
    throw new DomainError('BAD_DURATION', `复验时长无效：${duration}`);
  }
  // 带生命周期状态的预约只有仍占用工位时才阻挡；completed/withdrawn/merged 已释放。
  // 没有 status 的裸区间对象（如测试/外部排程）一律视为占用区间。
  const blockers = occupied.filter(appt => appt.status === undefined
    ? appt.start != null
    : appointmentHoldsSlot(appt));
  const slots = [];
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const [spanStart, spanEnd] = spans[spanIndex];
    if (dur > spanEnd - spanStart) continue;
    let starts;
    if (requestedStart != null) {
      starts = [Number(requestedStart)];
    } else {
      starts = [];
      for (let start = spanStart; start + dur <= spanEnd; start += 1) starts.push(start);
    }
    for (const start of starts) {
      if (!Number.isSafeInteger(start) || start < spanStart || start + dur > spanEnd) continue;
      const interval = { start, end: start + dur };
      const clashes = blockers.filter(b => intervalOverlaps(interval, { start: b.start, end: b.end }));
      if (clashes.length === 0) slots.push({ ...interval, spanIndex });
    }
  }
  return slots;
}

/** 找出互相重叠的活跃预约分组（同一唯一工位上的碰撞）。 */
export function detectSlotCollisions(appointments) {
  const active = appointments.filter(appointmentHoldsSlot).map(a => ({
    id: a.id, project: a.project, plate: a.plate, start: a.start, end: a.end,
    chainKey: a.chainKey ?? null, status: a.status,
  }));
  const groups = [];
  const assigned = new Set();
  for (const a of active) {
    if (assigned.has(a.id)) continue;
    const group = [a];
    assigned.add(a.id);
    let grew = true;
    while (grew) {
      grew = false;
      for (const b of active) {
        if (assigned.has(b.id)) continue;
        if (group.some(g => intervalOverlaps(g, b))) {
          group.push(b);
          assigned.add(b.id);
          grew = true;
        }
      }
    }
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

/** 证据是否覆盖某个网格坐标（pointReport 的 points 打点，或 pointsObserved 的单点）。 */
export function evidenceCovers(evidence, coord) {
  if (Array.isArray(evidence.points) && evidence.points.some(p => samePoint(p, coord))) return true;
  if (Array.isArray(evidence.point) && samePoint(evidence.point, coord)) return true;
  if (Array.isArray(evidence.coords) && evidence.coords.some(p => samePoint(p, coord))) return true;
  return false;
}

export function isBadResult(result) {
  return typeof result === 'string' && result.toLowerCase().startsWith('bad');
}

export function evidenceIsBad(evidence) {
  return isBadResult(evidence.result) || evidence.kind === 'pointsObserved' && isBadResult(evidence.payloadResult);
}

/**
 * 评估一条证据链对某窗的覆盖。chainEvidence 是本次签票实际采纳的证据（显式选择，
 * 这样同一物理坏点的重复报告不会被当作两份独立证明计入）。
 * 返回每个坐标的覆盖状态与阻断原因。
 */
export function verifyWindowChain({ tile, mount, epoch = null, windowName, views, chainEvidence = [], knownDefects = {} }) {
  const coords = views[windowName];
  if (!Array.isArray(coords)) {
    throw new DomainError('UNKNOWN_WINDOW', `资料中没有窗型 ${windowName}`);
  }
  const perCoord = coords.map((coord) => {
    const key = pointKey(tile, coord);
    const candidates = chainEvidence.filter((e) => {
      if (e.tile !== tile || e.mount !== mount) return false;
      if (epoch != null && e.epoch != null && e.epoch !== epoch) return false;
      return evidenceCovers(e, coord);
    });
    const bad = candidates.filter(e => evidenceIsBad(e));
    const marks = candidates.filter(e => !evidenceIsBad(e));
    const defect = knownDefects[key] ?? null;
    let status;
    if (candidates.length === 0) status = 'missing';
    else if (marks.length === 0 && bad.length > 0) status = 'blocked-bad-point';
    else status = 'covered';
    return {
      coord, key, status,
      evidenceKeys: candidates.map(e => e.factKey ?? e.id ?? e.key),
      badReports: bad.map(e => ({ factKey: e.factKey ?? e.id ?? e.key, source: e.source, key: e.key, result: e.result ?? e.payloadResult })),
      markCount: marks.length,
      knownSharedDefect: defect ? { pointKey: key, reportCount: defect.reportCount, shared: defect.shared } : null,
    };
  });
  const missing = perCoord.filter(c => c.status === 'missing').map(c => c.coord);
  const blocked = perCoord.filter(c => c.status === 'blocked-bad-point');
  const complete = missing.length === 0 && blocked.length === 0;
  const sharedDedup = perCoord
    .filter(c => c.knownSharedDefect?.shared)
    .map(c => ({ pointKey: c.key, distinctReports: c.knownSharedDefect.reportCount, countedPhysicalPoints: 1 }));
  return { window: windowName, tile, mount, epoch, complete, perCoord, missing, blocked, sharedDedup };
}

/**
 * 组合签票的纯规则判定。
 * 原边角票覆盖短窗坐标；保装位中心补测（另一种探头）覆盖短窗之外的坐标；
 * 三者（原票、转运、补测）必须属于同一装位代次；进出回证齐全。
 */
export function evaluateCombinedContinuation(input) {
  const {
    cornerTicket, cornerVerdict, centerVerdict, views,
    receipts = {}, sameMount = true, alignmentOpen = true,
    alternateProbe = null, centerProbe = null,
  } = input;
  const problems = [];
  if (!cornerTicket || cornerTicket.status !== 'effective') {
    problems.push({ code: 'CORNER_TICKET_NOT_EFFECTIVE', message: '旧边角凭条不在有效状态，不能作为组合证明的一角' });
  }
  if (cornerTicket?.window !== 'short') {
    problems.push({ code: 'CORNER_SCOPE_MISMATCH', message: '原票签的不是 short 边角窗，不能按边角票接续' });
  }
  if (cornerVerdict && !cornerVerdict.complete) {
    problems.push({ code: 'CORNER_EVIDENCE_INCOMPLETE', message: '边角窗覆盖证据不完整', details: cornerVerdict.missing });
  }
  const shortCoords = new Set((views.short ?? []).map(p => pointKey(cornerTicket?.tile ?? input.tile, p)));
  const fullCoords = views.full ?? [];
  const missingAfterCorner = fullCoords.filter(p => !shortCoords.has(pointKey(input.tile, p)));
  if (!centerVerdict || !centerVerdict.complete) {
    problems.push({ code: 'CENTER_SUPPLEMENT_INCOMPLETE', message: '保装位中心补测未覆盖组合所需坐标',
      details: centerVerdict ? centerVerdict.missing : missingAfterCorner });
  } else {
    const centerCovered = new Set(centerVerdict.perCoord.filter(c => c.status === 'covered').map(c => c.key));
    for (const p of missingAfterCorner) {
      if (!centerCovered.has(pointKey(input.tile, p))) {
        problems.push({ code: 'CENTER_MISSING_COORD', message: `中心补测缺少坐标 ${JSON.stringify(p)}` });
      }
    }
  }
  if (alternateProbe && centerProbe && centerProbe !== alternateProbe) {
    problems.push({ code: 'PROBE_NOT_ALTERNATE', message: `中心补测必须使用另一种探头 ${alternateProbe}，实际 ${centerProbe}` });
  }
  if (!sameMount) problems.push({ code: 'MOUNT_RELATION_BROKEN', message: '边角票、转运与中心补测不属于同一次装位，不能保留装位关系接续' });
  if (!alignmentOpen) problems.push({ code: 'MOUNT_SUPERSEDED', message: '该装位已被 changeAlignment 废止，衍生组合资格不能在旧装位下签出' });
  // 原站的“出”回证可以是封装回证或离场回证（模拟台两者都提供，剧本通常都取得）。
  if (!receipts.depart && !receipts.pack) problems.push({ code: 'MISSING_NORTH_EXIT', message: '缺原站封装或离场回证（sealMount/sealed-A 或 carriedAway/out-A）' });
  if (!receipts.receive) problems.push({ code: 'MISSING_SOUTH_ENTRY', message: '缺接收站实收回证（receivedSealed/dock-A）' });
  const advisories = [];
  if (!receipts.pack) advisories.push({ code: 'MISSING_PACK_RECEIPT', message: '缺封装回证（sealMount/sealed-A）；已有离场回证时不阻断签票，建议补齐' });
  if (!receipts.depart) advisories.push({ code: 'MISSING_DEPART_RECEIPT', message: '缺离场回证（carriedAway/out-A）；已有封装回证时不阻断签票，建议补齐' });
  for (const d of centerVerdict?.sharedDedup ?? []) {
    advisories.push({ code: 'SHARED_BAD_POINT_DEDUP', message: `共同坏点 ${d.pointKey} 的 ${d.distinctReports} 份报告按一个物理坏点去重，组合链只采纳独立探头补测`, ...d });
  }
  return { signable: problems.length === 0, problems, advisories };
}

/** 依赖图遍历：从一张票向上追溯它依赖的票/预约/转运/装位。 */
export function traceDependencies(ticket, book) {
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const visit = (node, kind, ref) => {
    const id = `${kind}:${ref}`;
    if (seen.has(id)) return;
    seen.add(id);
    nodes.push({ id, kind, ref, label: node?.label ?? ref, status: node?.status ?? null });
  };
  visit(ticket, 'ticket', ticket.id);
  const queue = [ticket];
  while (queue.length) {
    const t = queue.shift();
    const mountRef = { tile: t.tile, mount: t.mount, epoch: t.epoch ?? 1 };
    visit({ label: `${t.tile} @ ${t.mount}#e${t.epoch ?? 1}` }, 'mount', `${t.tile}:${t.mount}:e${t.epoch ?? 1}`);
    edges.push({ from: `ticket:${t.id}`, to: `mount:${t.tile}:${t.mount}:e${t.epoch ?? 1}`, relation: 'bound-to' });
    const basis = t.basis ?? {};
    for (const depId of basis.dependsOnTickets ?? []) {
      const dep = book.tickets?.[depId];
      edges.push({ from: `ticket:${t.id}`, to: `ticket:${depId}`, relation: 'depends-on' });
      if (dep) { visit(dep, 'ticket', dep.id); queue.push(dep); }
      else visit(null, 'ticket', depId);
    }
    if (basis.appointmentId) {
      const appt = book.appointments?.[basis.appointmentId];
      edges.push({ from: `ticket:${t.id}`, to: `appointment:${basis.appointmentId}`, relation: 'evidenced-by' });
      visit(appt, 'appointment', basis.appointmentId);
      if (appt?.deviceCommandId) {
        edges.push({ from: `appointment:${basis.appointmentId}`, to: `command:${appt.deviceCommandId}`, relation: 'device-command' });
        visit(null, 'command', appt.deviceCommandId);
      }
      for (const factKey of appt?.evidenceFactKeys ?? []) {
        edges.push({ from: `appointment:${basis.appointmentId}`, to: `evidence:${factKey}`, relation: 'field-report' });
        visit(book.facts?.[factKey] ?? { label: factKey }, 'evidence', factKey);
      }
    }
    for (const factKey of basis.evidenceFactKeys ?? []) {
      edges.push({ from: `ticket:${t.id}`, to: `evidence:${factKey}`, relation: 'proof-evidence' });
      visit(book.facts?.[factKey] ?? { label: factKey }, 'evidence', factKey);
    }
    if (basis.transportId) {
      const tr = book.transports?.[basis.transportId];
      edges.push({ from: `ticket:${t.id}`, to: `transport:${basis.transportId}`, relation: 'rides' });
      visit(tr, 'transport', basis.transportId);
      for (const [stage, r] of Object.entries(tr?.receipts ?? {})) {
        if (r) {
          edges.push({ from: `transport:${basis.transportId}`, to: `receipt:${stage}:${r.key ?? r.proof}`, relation: `receipt-${stage}` });
          visit({ status: 'observed', label: `${stage}:${r.proof ?? r.key}` }, 'receipt', `${stage}:${r.key ?? r.proof}`);
        }
      }
    }
  }
  return { nodes, edges };
}

/**
 * 接线/定标变更后，找出依赖某装位代次的衍生资格与受影响使用者。
 * 原始签发票（kind==='original'，如旧边角凭条）只作历史保留，不被废止；
 * independent 票属于别的片/装位，不受影响。
 */
export function affectedByAlignmentChange(book, { tile, mount, epoch }) {
  const invalidatedTickets = [];
  const preservedTickets = [];
  const unaffectedTickets = [];
  for (const ticket of Object.values(book.tickets ?? {})) {
    const sameMount = ticket.tile === tile && ticket.mount === mount && (ticket.epoch ?? 1) === epoch;
    if (!sameMount) {
      unaffectedTickets.push(ticket.id);
      continue;
    }
    if (ticket.kind === 'original') {
      preservedTickets.push(ticket.id);
    } else if (ticket.status === 'effective') {
      invalidatedTickets.push(ticket.id);
    }
  }
  const affectedUsers = [];
  for (const [use, assignment] of Object.entries(book.uses ?? {})) {
    const ticket = book.tickets?.[assignment.ticketId];
    if (invalidatedTickets.includes(assignment.ticketId) || (ticket && ticket.tile === tile && ticket.mount === mount && ticket.kind !== 'original')) {
      affectedUsers.push({
        kind: 'read-window-use', use, consumer: book.consumer ?? '接收站值班簿',
        ticketId: assignment.ticketId, readback: assignment.readback ?? null,
        action: '读窗当前指向被废止的衍生资格，需改派有效票或在新装位下复验',
      });
    }
  }
  for (const [orderId, order] of Object.entries(book.case?.orders ?? {})) {
    if (order.plate === tile || order.purpose === 'full') {
      const use = orderId === 'corner' ? 'corner' : orderId === 'full' ? 'full' : null;
      const assignment = use ? book.uses?.[use] : null;
      if (assignment && invalidatedTickets.includes(assignment.ticketId)) {
        affectedUsers.push({ kind: 'order', orderId, due: order.due ?? null, use, ticketId: assignment.ticketId,
          action: '工单的资格来源随装位变更失效，需追办' });
      }
    }
  }
  for (const appt of Object.values(book.appointments ?? {})) {
    if (appt.tile === tile && appt.mount === mount && appointmentHoldsSlot(appt)) {
      affectedUsers.push({ kind: 'review-appointment', appointmentId: appt.id, project: appt.project, status: appt.status,
        action: '该复验安排依赖被变更的装位，应改约或撤回' });
    }
  }
  return { invalidatedTickets, preservedTickets, unaffectedTickets, affectedUsers };
}

/** 值班总览用：计算唯一复验位当前占用与等待者。 */
export function reviewSlotStatus(book, spans) {
  const active = Object.values(book.appointments ?? {}).filter(appointmentHoldsSlot);
  const holders = active.map(a => ({
    id: a.id, appointmentId: a.id, project: a.project, plate: a.plate, start: a.start, end: a.end,
    status: a.status, chainKey: a.chainKey ?? null,
  })).sort((a, b) => a.start - b.start);
  const queue = (book.queue ?? []).filter(q => q.status === 'queued');
  const next = findBookingSlots(spans, 3, active);
  const earliestFree = holders.length ? Math.max(...holders.map(h => h.end)) : spans[0]?.[0] ?? null;
  return { resource: RESOURCE_REVIEW_SLOT, spans, occupied: holders.length > 0, holders, queue, earliestFree,
    nextSlots: next.slice(0, 6) };
}
