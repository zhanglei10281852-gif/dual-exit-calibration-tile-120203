// 联调剧本：用两台真实 field-sim 模拟台驱动 Workbench，覆盖题目要求的完整办理链
// 与“碰撞 + 重连 + 依赖确认 + 释放复验位”的恢复演练。测试与 joint-debug.mjs 共用。

import { join } from 'node:path';
import { Workbench } from './workbench.mjs';
import { loadInputs } from './duty-book.mjs';
import { startPair, tempRunDir, INPUTS_DIR } from './sim-harness.mjs';

async function panel(wb, station, key, commandId = null) {
  return wb.device(station).panelReport(key, commandId);
}

async function panelAndSync(wb, station, key, commandId = null) {
  const posted = await panel(wb, station, key, commandId);
  const sync = await wb.sync({ stations: [station] });
  return { posted, sync: sync[station] };
}

export async function bootWorld(runDir) {
  const pair = await startPair(runDir);
  const inputs = await loadInputs(INPUTS_DIR);
  const bookFile = join(runDir, 'duty-book.json');
  const wb = await Workbench.open({ bookFile, inputs, devices: pair.urls });
  return { pair, inputs, bookFile, wb };
}

/** 标准工作日剧本：原站试测/限制/托运 → 南站实收 → U 独立开线 → A 组合接续 → 换定标追人 → 改派。 */
export async function runHappyFlow(wb) {
  const steps = [];
  const record = (name, fn) => steps.push({ name, ...fn() });

  await wb.sync();

  // 1) 原站：资格限制（A 仅短窗有效，整窗不得凭共享坏点旧报告签）
  await wb.recordRestriction({
    id: 'restrict-A-short', tile: 'A', mount: 'j1', window: 'short', actor: 'north-duty',
    reason: 'A 的边角窗与接收站整窗共享物理坏点 A:1:1；短窗已签，整窗需同装位组合补测',
  });

  // 2) 原站：建保装位转运 T13，并提交封装/离场动作
  await wb.startTransport({ id: 'T13', tile: 'A', mount: 'j1', span: [9, 13], actor: 'north-duty' });
  await wb.submitDeviceAction('north', 'pack', 'A', 'cmd-north-pack-T13');
  await wb.submitDeviceAction('north', 'dispatch', 'A', 'cmd-north-dispatch-T13');

  // 3) 原站面板证据：试测打点 n1（共享坏点）、封装回证、离场回证
  await panelAndSync(wb, 'north', 'n1');
  await panelAndSync(wb, 'north', 'shared-13', 'cmd-north-pack-T13');
  await panelAndSync(wb, 'north', 'left', 'cmd-north-dispatch-T13');

  // 4) 南站：U 占唯一复验位 9–12 独立校准；V 同时段请求必然冲突 → 排队
  const uAppt = await wb.arrangeReview({
    id: 'appt-U-full', project: 'full', plate: 'U', mount: 'j2', window: 'full',
    probe: 'independent', start: 9, duration: 3, actor: 'south-duty', commandId: 'cmd-south-fullreview-U',
  });
  let vConflict = null;
  try {
    await wb.arrangeReview({
      id: 'appt-V-first', project: 'checkV', plate: 'V', window: 'full', probe: 'independent',
      start: 9, duration: 3, actor: 'south-duty', submitCommand: false,
    });
  } catch (error) {
    vConflict = { code: error.code, message: error.message, details: error.details };
  }

  // 5) U 实到、独立打点、复验闭环、签独立整窗并交给读窗（备用片开线）
  await wb.markArrival({ appointmentId: uAppt.id, minute: 11, actor: 'south-duty' });
  await panelAndSync(wb, 'south', 'check-u', 'cmd-south-fullreview-U');
  const uFinished = await wb.finishReview({ appointmentId: uAppt.id, actor: 'south-duty' });
  await wb.assignReadWindow({ use: 'full', ticketId: uFinished.ticket.id, actor: 'south-duty', note: 'U 独立校准先开整窗线' });

  // 6) 南站：实收 A（receive 动作 + 到件回证），并验证重复实收幂等
  await wb.submitDeviceAction('south', 'receive', 'A', 'cmd-south-receive-T13');
  await panelAndSync(wb, 'south', 'shared-13', 'cmd-south-receive-T13');
  const duplicateSubmit = await wb.receiveActual({ transportId: 'T13', commandId: 'cmd-south-receive-T13' });
  const duplicateResend = await panelAndSync(wb, 'south', 'shared-13', 'cmd-south-receive-T13');

  // 7) A 保装位中心补测：14–17（落在 14–18 段，duration 3），p-center 另一种探头
  const cAppt = await wb.arrangeReview({
    id: 'appt-A-center', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1',
    window: 'full', probe: 'p-center', start: 14, duration: 3, actor: 'south-duty', commandId: 'cmd-south-center-A',
  });
  await wb.markArrival({ appointmentId: cAppt.id, minute: 16, actor: 'south-duty' });
  await panelAndSync(wb, 'south', 'center-a', 'cmd-south-center-A');
  await wb.finishReview({ appointmentId: cAppt.id, actor: 'south-duty' });

  // 8) 保留装位关系的组合签票，并把整窗读窗交给组合票
  const combined = await wb.signCombined({ transportId: 'T13', centerAppointmentId: cAppt.id, actor: 'duty-clerk' });
  await wb.assignReadWindow({ use: 'full', ticketId: combined.ticket.id, actor: 'duty-clerk', note: '同次装位 j1 组合验证签整窗' });

  // 9) 南站探头报告接线实际变更 j1 -> j3（minute 19）
  const alignmentSync = await panelAndSync(wb, 'south', 'j2-real');

  // 10) 变更后处置：整窗读窗改派到不受影响的 U 独立票，恢复生产线
  const reassigned = await wb.assignReadWindow({ use: 'full', ticketId: 'full-U-j2', actor: 'duty-clerk', note: 'j1 换定标后整窗读窗切回独立备用片 U' });

  // 11) V 迟些处理：A 段释放后改约 14–17，登记实到后中途撤回（保留记录、释放工位）
  const vLate = await wb.arrangeReview({
    id: 'appt-V-late', project: 'checkV', plate: 'V', window: 'full', probe: 'independent',
    start: 14, duration: 3, actor: 'south-duty', commandId: 'cmd-south-fullreview-V',
  });
  await wb.markArrival({ appointmentId: vLate.id, minute: 17, actor: 'south-duty' });
  await wb.withdrawReview({ appointmentId: vLate.id, reason: '来源待核实，值班员决定退回排队流程，中途撤回', actor: 'south-duty' });

  return {
    steps,
    ids: { uAppt: uAppt.id, center: cAppt.id, combined: combined.ticket.id, vLate: vLate.id },
    vConflict,
    duplicateSubmit: duplicateSubmit.duplicate,
    duplicateRedeliveries: wb.data().receipts['received-j1']?.duplicateDeliveries?.length ?? 0,
    alignmentEffect: alignmentSync.sync.effects.find(e => e.type === 'alignment-changed')?.impact ?? null,
    reassignedReadback: reassigned.readback,
  };
}

/** 对剧本结束后的值班簿做不变量核验，返回问题列表（空数组即全部符合规程）。 */
export function verifyHappy(wb, flow = null) {
  const d = wb.data();
  const problems = [];
  const check = (cond, message) => { if (!cond) problems.push(message); };

  check(d.tickets.corner?.status === 'effective', '旧边角票 corner 必须仍为 effective（保留旧凭条）');
  const cornerQuery = wb.queryTicket('corner');
  check(cornerQuery.window === 'short' && cornerQuery.mount === 'j1', '旧边角票查询必须仍是 short@j1');
  check(/不得.*整窗|不能据此解释为整窗/.test(cornerQuery.interpretation), '旧票查询说明必须禁止换定标后解释成整窗');

  check(d.tickets['full-U-j2']?.status === 'effective', 'U 独立整窗票必须生效且不受 j1 变更影响');
  check(d.tickets['full-A-j1-combined']?.status === 'superseded', 'j1->j3 后 A 组合衍生票必须被废止（superseded）');

  const impact = d.alignments.at(-1)?.impact;
  check(impact?.invalidatedTickets?.includes('full-A-j1-combined'), '接线变更必须废止组合票');
  check(impact?.preservedTickets?.includes('corner'), '旧边角票必须列入保留');
  check(impact?.unaffectedTickets?.includes('full-U-j2'), 'U 独立票必须列为不受影响');
  check((impact?.affectedUsers ?? []).some(u => u.kind === 'read-window-use' && u.use === 'full'), '必须追到 full 读窗使用者（值班簿）');
  check((impact?.affectedUsers ?? []).some(u => u.kind === 'order' && u.orderId === 'full'), '必须追到 full 工单');

  const tr = d.transports.T13;
  check(tr?.receipts.pack?.proof === 'sealed-A', '缺原站封装回证 sealed-A');
  check(tr?.receipts.depart?.proof === 'out-A', '缺原站离场回证 out-A');
  check(tr?.receipts.receive?.proof === 'dock-A', '缺南站实收回证 dock-A');
  check(d.receipts['received-j1']?.duplicateDeliveries?.length >= 1, '重复实收事件必须被幂等记录为重复送达');

  check(flow?.vConflict?.code === 'SLOT_CONFLICT', 'V 在 9–12 与 U 撞位时必须收到 SLOT_CONFLICT 并入队');
  check(d.queue.some(q => q.plate === 'V' && q.status === 'queued' || q.status === 'promoted'), 'V 必须进入排队/已 promoted 记录');
  check(d.appointments['appt-V-late']?.status === 'withdrawn', 'V 晚段安排必须可中途撤回并留痕');

  const board = wb.board();
  check(board.reviewSlot.occupied === false, '剧本结束后唯一复验位必须真正释放（无活跃占用）');
  check(board.collisions.length === 0, '结束态不应残留碰撞分组');
  check(d.readback.ticket === 'full-U-j2' && d.readback.mount === 'j2', '变更处置后值班簿 readback 应切回 U/j2/full');

  const trace = wb.traceTicket('full-A-j1-combined');
  const refs = trace.graph.nodes.map(n => n.ref).join('|');
  check(refs.includes('corner') && refs.includes('T13') && refs.includes('appt-A-center') && refs.includes('A:j1:e1'),
    '组合票依赖图必须能确认 corner 票 / T13 转运 / 中心安排 / A:j1:e1 装位');
  return problems;
}

/**
 * 碰撞 + 重连恢复演练：
 * U 已打点但工具未闭环；A 中心补测存在一份同链陈旧重复预约造成工位碰撞；
 * 南站面板重启（新 boot、事件清空、命令记录保留）；用同一值班簿新开 Workbench 执行 reconcile，
 * 确认票-装位依赖、闭环 U、合并重复预约，随后补报 center-a、签组合、换定标、释放工位并让 V 改约撤回。
 */
export async function runReconnectFlow(wb) {
  const d = wb.data();
  const problems = [];
  const check = (cond, message) => { if (!cond) problems.push(message); };

  // U：预约 + 实到 + 打点入账，但故意不 finish（模拟工具在闭环前断线）
  const u = await wb.arrangeReview({
    id: 'appt-U', project: 'full', plate: 'U', mount: 'j2', window: 'full',
    probe: 'independent', start: 9, duration: 3, commandId: 'cmd-u',
  });
  await wb.markArrival({ appointmentId: u.id, minute: 11 });
  await panelAndSync(wb, 'south', 'check-u', 'cmd-u');

  // A 转运与三端回证
  await wb.startTransport({ id: 'T13', tile: 'A', mount: 'j1' });
  await wb.submitDeviceAction('north', 'pack', 'A', 'cmd-pack');
  await wb.submitDeviceAction('north', 'dispatch', 'A', 'cmd-dispatch');
  await panelAndSync(wb, 'north', 'n1');
  await panelAndSync(wb, 'north', 'shared-13', 'cmd-pack');
  await panelAndSync(wb, 'north', 'left', 'cmd-dispatch');
  await wb.submitDeviceAction('south', 'receive', 'A', 'cmd-receive');
  await panelAndSync(wb, 'south', 'shared-13', 'cmd-receive');

  // A 中心补测正式预约 + 一份来自陈旧第二台账的同链重复预约（[15,18] 与 [14,17] 碰撞）
  const center = await wb.arrangeReview({
    id: 'appt-A-center', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1',
    window: 'full', probe: 'p-center', start: 14, duration: 3, commandId: 'cmd-center',
  });
  const stale = await wb.arrangeReview({
    id: 'appt-A-center-stale', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1',
    window: 'full', probe: 'p-center', start: 15, duration: 3, force: true,
    commandId: 'cmd-center-stale', origin: 'stale-second-desk',
  });
  check(wb.board().collisions.length === 1, '碰撞演练前置：应检出 1 组重叠预约');

  // 设备重启（面板 reboot：boot+1、日志清空；已接受命令与回证绑定保留在状态文件）
  await wb.device('south').panelReboot();

  // 调用方负责用同一 bookFile 新开 Workbench 模拟工具重连；这里直接在同一 wb 上 reconcile
  // （reconcile 内部会处理 409 代次切换并重新核对 /commands）。
  const reconcile = await wb.reconcile();
  check(reconcile.completed.includes('appt-U'), '重连 reconcile 应依据已持久化打点闭环 U 并释放其工位');
  check(d.tickets['full-U-j2']?.status === 'effective', 'U 独立票应在重连后补签生效');
  check(reconcile.merged.some(m => m.merged === 'appt-A-center-stale' && m.into === 'appt-A-center'), '同链陈旧重复预约应合并到 canonical');
  check(reconcile.stillHeld.some(a => a.id === 'appt-A-center'), 'A 中心尚未补测时 canonical 预约必须仍占用工位');
  check(reconcile.synced.south.notes.some(n => n.includes('boot=2')), '应识别南站新 boot=2 并重置游标');

  // 重连后补报中心打点（新代次 seq 从 1 开始），闭环 + 组合签
  await panelAndSync(wb, 'south', 'center-a', 'cmd-center');
  await wb.finishReview({ appointmentId: center.id });
  const combined = await wb.signCombined({ transportId: 'T13', centerAppointmentId: center.id });
  check(combined.ticket.id === 'full-A-j1-combined', '重连补测后应能签出组合票');

  // 接线变更
  await panelAndSync(wb, 'south', 'j2-real');
  check(d.tickets['full-A-j1-combined'].status === 'superseded', '换定标后组合票应废止');

  // 工位真正释放：V 此刻可改约进 14–17，登记实到再撤回
  check(wb.board().reviewSlot.occupied === false, 'A 中心完成/重复合并后复验位应空闲');
  const v = await wb.arrangeReview({
    id: 'appt-V-after-reconnect', project: 'checkV', plate: 'V', window: 'full', probe: 'independent',
    start: 14, duration: 3, commandId: 'cmd-v-late',
  });
  check(v.start === 14 && v.end === 17, '释放后 V 应能排进 14–17');
  await wb.markArrival({ appointmentId: v.id, minute: 17 });
  await wb.withdrawReview({ appointmentId: v.id, reason: '重连演练：撤回 V 晚段', actor: 'south-duty' });
  check(wb.board().reviewSlot.occupied === false, '撤回后工位再次空闲');

  const trace = wb.traceTicket('full-A-j1-combined');
  const refs = trace.graph.nodes.map(n => n.ref).join('|');
  check(refs.includes('A:j1:e1') && refs.includes('corner') && refs.includes('T13'), '重连后依赖图仍能确认票↔装位↔转运');

  return { reconcile, problems, combinedId: combined.ticket.id };
}

/** 一键联调演示：临时目录起两台模拟台，跑标准剧本并核验，结束回收。 */
export async function runHappyDemo() {
  const runDir = await tempRunDir('handover-demo-');
  const world = await bootWorld(runDir);
  try {
    const flow = await runHappyFlow(world.wb);
    const problems = verifyHappy(world.wb, flow);
    const board = world.wb.board();
    return { runDir, flow, problems, board, urls: world.pair.urls, stop: () => world.pair.stop() };
  } catch (error) {
    await world.pair.stop();
    throw error;
  }
}
