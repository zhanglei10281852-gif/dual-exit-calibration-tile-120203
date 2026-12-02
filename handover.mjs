#!/usr/bin/env node
// 接续工具命令行：值班人员可查看可选范围/工位等待，并正式提交安排、实到、撤回、
// 同步设备、办理实收/复验/组合签票/读窗指派/退回/对账。所有命令支持 --json。
//
// 示例：
//   node handover.mjs board --book /tmp/duty.json --north-url http://127.0.0.1:PORT_A --south-url http://...
//   node handover.mjs arrange --book /tmp/duty.json --project full --plate U --start 9 --duration 3 --command-id cmd-u
//   node handover.mjs serve --book /tmp/duty.json --port 8787 --north-url ... --south-url ...

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workbench } from './handover/workbench.mjs';
import { loadInputs } from './handover/duty-book.mjs';
import { createWorkbenchServer, listen } from './handover/server.mjs';
import { DomainError } from './handover/domain.mjs';
import { DeviceHttpError } from './handover/device-client.mjs';

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) { opts[key] = true; }
      else { opts[key] = next; i += 1; }
    } else opts._.push(token);
  }
  return opts;
}

const num = v => (v == null || v === true ? null : Number(v));
const str = v => (v == null || v === true ? null : String(v));

function out(value, asJson, human) {
  if (asJson) console.log(JSON.stringify(value, null, 2));
  else console.log(typeof human === 'function' ? human(value) : human ?? JSON.stringify(value, null, 2));
}

function fail(error, asJson) {
  const code = error.code ?? (error instanceof DeviceHttpError ? `DEVICE_${error.status}` : 'INTERNAL');
  if (asJson) {
    console.error(JSON.stringify({ error: { code, message: error.message, details: error.details ?? error.body ?? null } }, null, 2));
  } else {
    console.error(`错误[${code}] ${error.message}`);
    if (error.details?.holders) {
      console.error('占用者：' + error.details.holders.map(h => `${h.project}/${h.plate} ${h.start}-${h.end}(${h.status})`).join('；'));
    }
    if (error.details?.problems) console.error('阻断：' + error.details.problems.map(p => p.message).join('；'));
  }
  process.exitCode = 1;
}

function formatBoard(b, devices) {
  const lines = [];
  lines.push(`== ${b.consumer} 接续值班总览 ==`);
  lines.push(`当前读窗 readback：${b.readback.ticket} / ${b.readback.tile} / ${b.readback.mount} / ${b.readback.window}`);
  if (devices) {
    for (const s of ['north', 'south']) {
      const d = devices[s];
      lines.push(`设备 ${s}：${d?.reachable ? `在线 source=${d.source} boot=${d.boot} tail=${d.tail} wire=${d.wire}` : d?.configured ? '不可达（' + d.error + '）' : '未配置地址'}`);
    }
  }
  const slot = b.reviewSlot;
  lines.push(`\n[唯一复验位] 时段 ${slot.spans.map(s => s.join('–')).join('、')}；${slot.occupied ? '占用：' + slot.holders.map(h => `${h.project}/${h.plate} ${h.id} ${h.start}-${h.end} ${h.status}`).join('；') : '空闲'}`);
  if (slot.queue.length) lines.push('排队：' + slot.queue.map(q => `${q.id} ${q.project}/${q.plate}（${q.reason}）`).join('；'));
  if (b.collisions.length) lines.push('碰撞：' + b.collisions.map(g => g.map(a => a.id).join(' × ')).join('；'));
  lines.push('\n[可选试测与接续]');
  for (const o of b.options) {
    lines.push(`- ${o.label} [${o.state}]`);
    for (const s of o.selectable ?? []) lines.push(`    · ${s}`);
  }
  lines.push('\n[转运接续清单]');
  for (const c of b.continuations) {
    lines.push(`- ${c.transportId} ${c.tile}@${c.mount}：封装${c.checklist.northPack ? '✓' : '✗'} 离场${c.checklist.northDepart ? '✓' : '✗'} 实收${c.checklist.southReceive ? '✓' : '✗'} 旧票${c.checklist.cornerEffective ? '✓' : '✗'} 补测${c.checklist.centerCompleted ? '✓' : '✗'} 装位一致${c.checklist.mountPreserved ? '✓' : '✗'} → ${c.signed ? '已签 ' + c.signed.id + '(' + c.signed.status + ')' : c.signable ? '可签组合票' : '不可签：' + c.problems.map(p => p.message).join('；')}`);
  }
  lines.push('\n[票]');
  for (const t of b.tickets) lines.push(`- ${t.id} [${t.kind}] ${t.tile}/${t.mount}#e${t.epoch}/${t.window} ${t.status}（装位 ${t.mountStatus}）${t.dependsOn.length ? ' 依赖 ' + t.dependsOn.join(',') : ''}`);
  if (b.alignments.length) {
    lines.push('\n[接线变更与影响]');
    for (const a of b.alignments) lines.push(`- ${a.tile} ${a.from}→${a.to} @${a.minute}：废止 ${a.invalidated.join(',') || '无'}，受影响使用者 ${a.affectedCount}`);
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts._[0];
  if (!command || command === '--help' || command === 'help') {
    console.log(`用法：node handover.mjs <命令> [--book 路径] [--inputs 目录] [--north-url URL] [--south-url URL] [--json]
命令：board | sync | restrict | transport-start | command | receive | arrange | arrive | withdraw |
      reschedule | finish | sign-combined | assign-read | return | query-ticket | query-use |
      affected | reconcile | record-alignment | confirm-identity | serve`);
    return;
  }
  const asJson = Boolean(opts.json);
  const bookFile = resolve(str(opts.book) ?? process.env.HANDOVER_BOOK ?? resolve(REPO_ROOT, 'handover-book.json'));
  const inputsDir = resolve(str(opts.inputs) ?? resolve(REPO_ROOT, 'inputs'));
  const devices = { north: str(opts['north-url']) ?? null, south: str(opts['south-url']) ?? null };

  if (command === 'serve') {
    const inputs = await loadInputs(inputsDir);
    const wb = await Workbench.open({ bookFile, inputs, devices });
    const server = createWorkbenchServer(wb);
    const info = await listen(server, num(opts.port) ?? 8787, str(opts.host) ?? '127.0.0.1');
    console.log(JSON.stringify({ workbench: info.url, book: bookFile, devices }, null, 2));
    const shutdown = () => server.close(() => process.exit(0));
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
    return;
  }

  const inputs = await loadInputs(inputsDir);
  const wb = await Workbench.open({ bookFile, inputs, devices });

  switch (command) {
    case 'board': {
      const board = wb.board();
      const dev = devices.north || devices.south ? await wb.deviceStatus() : null;
      out({ board, devices: dev }, asJson, () => formatBoard(board, dev));
      break;
    }
    case 'sync': out(await wb.sync(), asJson); break;
    case 'restrict':
      out(await wb.recordRestriction({ id: str(opts.id), tile: str(opts.tile) ?? 'A', mount: str(opts.mount) ?? 'j1', window: str(opts.window) ?? 'short', actor: str(opts.actor) ?? 'north-duty', reason: str(opts.reason) }), asJson, r => `已登记资格限制 ${r.id}：${r.tile}/${r.mount}/${r.window}（允许 ${r.allows.join(',')}）`);
      break;
    case 'transport-start':
      out(await wb.startTransport({ id: str(opts.id) ?? 'T13', tile: str(opts.tile) ?? 'A', mount: str(opts.mount) ?? 'j1', actor: str(opts.actor) ?? 'north-duty' }), asJson, r => `转运单 ${r.id} 已建：${r.tile}@${r.mount} 时段 ${JSON.stringify(r.span)}`);
      break;
    case 'command':
      out(await wb.submitDeviceAction(str(opts.station), str(opts.verb), str(opts.subject), str(opts.id), { actor: str(opts.actor) }), asJson, r => `设备命令已提交：${str(opts.station)} ${str(opts.verb)} ${str(opts.subject)} id=${str(opts.id)} phase=${r.phase}`);
      break;
    case 'receive':
      out(await wb.receiveActual({ transportId: str(opts.transport) ?? 'T13', commandId: str(opts['command-id']), actor: str(opts.actor) ?? 'south-duty' }), asJson, r => r.duplicate ? `重复实收办理：沿用凭据 ${r.receipt.id}（第 ${r.receipt.count} 次送达）` : `实收动作已提交 ${r.transport.id}，等待设备回证后 sync 入账`);
      break;
    case 'arrange':
      out(await wb.arrangeReview({
        id: str(opts.id), project: str(opts.project), plate: str(opts.plate),
        mount: str(opts.mount), window: str(opts.window) ?? 'full', probe: str(opts.probe),
        start: num(opts.start), duration: num(opts.duration) ?? 3,
        commandId: str(opts['command-id']), submitCommand: opts['no-device'] !== true,
        force: opts.force === true, kind: str(opts.kind), actor: str(opts.actor) ?? 'south-duty',
      }), asJson, r => `复验安排 ${r.id}：${r.project}/${r.plate} ${r.mount}/${r.window} 时段 ${r.start}-${r.end} 状态 ${r.status}${r.deviceCommandId ? '，设备命令 ' + r.deviceCommandId : ''}${r.identityUnknown ? '（片身份不明，签票前需确认或退回）' : ''}`);
      break;
    case 'arrive':
      out(await wb.markArrival({ appointmentId: str(opts.appt), minute: num(opts.minute), actor: str(opts.actor) }), asJson, r => `已登记实到：${r.id} minute=${r.arrivedMinute}，状态 ${r.status}`);
      break;
    case 'withdraw':
      out(await wb.withdrawReview({ appointmentId: str(opts.appt), reason: str(opts.reason) ?? '值班人员中途撤回', actor: str(opts.actor) }), asJson, r => `已中途撤回 ${r.id}（${r.start}-${r.end} 工位释放）`);
      break;
    case 'reschedule':
      out(await wb.rescheduleReview({ appointmentId: str(opts.appt), start: num(opts.start), actor: str(opts.actor) }), asJson, r => `已改约 ${r.id} → ${r.start}-${r.end}`);
      break;
    case 'finish':
      out(await wb.finishReview({ appointmentId: str(opts.appt), actor: str(opts.actor) }), asJson, r => r.ticket ? `复验闭环 ${r.appt.id}，签票 ${r.ticket.id}（${r.ticket.status}），工位释放` : `补测闭环 ${r.appt.id}，工位释放（组合票用 sign-combined 另签）`);
      break;
    case 'sign-combined':
      out(await wb.signCombined({ transportId: str(opts.transport) ?? 'T13', centerAppointmentId: str(opts.center), actor: str(opts.actor) ?? 'duty-clerk' }), asJson, r => `组合资格已签：${r.ticket.id}（${r.ticket.tile}/${r.ticket.mount}/${r.ticket.window}）${r.reused ? '（沿用既有有效票）' : ''}`);
      break;
    case 'assign-read':
      out(await wb.assignReadWindow({ use: str(opts.use) ?? 'full', ticketId: str(opts.ticket), actor: str(opts.actor) ?? 'duty-clerk', note: str(opts.note) }), asJson, r => `读窗已指派 ${r.use} → ${r.ticketId}，readback=${JSON.stringify(r.readback)}`);
      break;
    case 'return':
      out(await wb.returnPlate({ tile: str(opts.tile) ?? 'A', reason: str(opts.reason) ?? '值班员办理退回', actor: str(opts.actor) }), asJson, r => `退片 ${r.id}：${r.tile}；取消安排 ${r.cancelledAppointments.join(',') || '无'}；废止票 ${r.revokedTickets.join(',') || '无'}；旧凭条保留`);
      break;
    case 'query-ticket':
      out(wb.queryTicket(str(opts.id) ?? 'corner'), asJson, t => `${t.ticket}：${t.tile}/${t.mount}#e${t.epoch}/${t.window} ${t.status}\n${t.interpretation}`);
      break;
    case 'query-use':
      out(wb.queryUse(str(opts.project) ?? 'full'), asJson, u => u.assigned ? `用途 ${u.use} → ${u.assignment.ticketId} readback=${JSON.stringify(u.readback)}\n${u.ticket?.note ?? ''}` : `用途 ${u.use} 尚未指派；可选范围见 board`);
      break;
    case 'affected': {
      const impact = wb.data().lastAlignmentImpact ?? null;
      out({ impact, alignments: wb.data().alignments }, asJson, () => impact ? `废止 ${impact.invalidatedTickets.join(',')}；保留 ${impact.preservedTickets.join(',')}；不受影响 ${impact.unaffectedTickets.join(',')}；受影响使用者 ${impact.affectedUsers.length} 个` : '尚无接线变更记录');
      break;
    }
    case 'reconcile':
      out(await wb.reconcile(), asJson, r => `对账完成：闭环 ${r.completed.join(',') || '无'}；签票 ${r.issuedTickets.join(',') || '无'}；合并 ${r.merged.map(m => `${m.merged}→${m.into}`).join(',') || '无'}；仍占用 ${r.stillHeld.map(a => a.id).join(',') || '无'}`);
      break;
    case 'record-alignment':
      out(await wb.recordAlignment({ tile: str(opts.tile) ?? 'A', from: str(opts.from) ?? 'j1', to: str(opts.to) ?? 'j3', minute: num(opts.minute), source: 'cli', key: str(opts.key) }), asJson, i => `装位变更已入账：废止 ${i.invalidatedTickets.join(',') || '无'}，受影响 ${i.affectedUsers.length}`);
      break;
    case 'confirm-identity':
      out(await wb.confirmPlateIdentity({ plate: str(opts.plate), mount: str(opts.mount), orientation: str(opts.orientation) }), asJson, p => `片 ${p.plate} 身份确认：mount=${p.mount}`);
      break;
    default:
      throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${command}（运行 node handover.mjs help 查看）`);
  }
}

main().catch(error => fail(error, process.argv.includes('--json')));
