import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Workbench } from './handover/workbench.mjs';
import { INPUTS_DIR } from './handover/sim-harness.mjs';

async function freshWorkbench(t) {
  const dir = await mkdtemp(join(tmpdir(), 'handover-book-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wb = await Workbench.open({ bookFile: join(dir, 'book.json'), inputsDir: INPUTS_DIR });
  return { wb, dir };
}

function injectFact(wb, fact) {
  wb.data().facts[fact.factKey] = { generations: [], ...fact };
}

test('退回 A：组合资格废止、读窗回退旧边角、corner 与 U 独立使用权保留', async (t) => {
  const { wb } = await freshWorkbench(t);

  await wb.startTransport({ id: 'T13', tile: 'A', mount: 'j1' });
  const u = await wb.arrangeReview({
    id: 'appt-U', project: 'full', plate: 'U', mount: 'j2', window: 'full',
    probe: 'independent', start: 9, duration: 3, submitCommand: false,
  });
  injectFact(wb, {
    factKey: 'test:u', station: 'test', source: 'test', key: 'u', kind: 'pointReport', minute: 11,
    tile: 'U', mount: 'j2', epoch: 1, probe: 'independent',
    points: [[0, 0], [0, 1], [1, 0], [1, 1]],
  });
  u.evidenceFactKeys.push('test:u');
  await wb.book.persist();
  const uDone = await wb.finishReview({ appointmentId: 'appt-U' });
  assert.equal(uDone.ticket.id, 'full-U-j2');

  const center = await wb.arrangeReview({
    id: 'appt-A-center', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1',
    window: 'full', probe: 'p-center', start: 14, duration: 3, submitCommand: false,
  });
  injectFact(wb, {
    factKey: 'test:center', station: 'test', source: 'test', key: 'center-a', kind: 'pointReport', minute: 16,
    tile: 'A', mount: 'j1', epoch: 1, probe: 'p-center', points: [[1, 0], [1, 1]],
  });
  center.evidenceFactKeys.push('test:center');
  await wb.book.persist();
  await wb.finishReview({ appointmentId: 'appt-A-center' });
  wb.data().transports.T13.receipts = {
    pack: { key: 'north:shared-13', proof: 'sealed-A' },
    depart: { key: 'north:left', proof: 'out-A' },
    receive: { key: 'south:shared-13', proof: 'dock-A' },
  };
  await wb.book.persist();
  const combined = await wb.signCombined({ transportId: 'T13', centerAppointmentId: 'appt-A-center' });
  await wb.assignReadWindow({ use: 'full', ticketId: combined.ticket.id });
  assert.deepEqual(wb.data().readback, { ticket: 'full-A-j1-combined', tile: 'A', mount: 'j1', window: 'full' });

  const ret = await wb.returnPlate({ tile: 'A', reason: '装位变更后实物退回原站' });
  assert.ok(ret.revokedTickets.includes('full-A-j1-combined'));
  assert.equal(wb.data().tickets['full-A-j1-combined'].status, 'revoked');
  assert.equal(wb.data().transports.T13.status, 'returned');
  // 旧边角凭条与另一站（U）已生效使用权保留
  assert.equal(wb.data().tickets.corner.status, 'effective');
  assert.equal(wb.data().tickets['full-U-j2'].status, 'effective');
  assert.equal(wb.data().uses.full.status, 'revoked');
  assert.deepEqual(wb.data().readback, { ticket: 'corner', tile: 'A', mount: 'j1', window: 'short' });
  // 值班员可把整窗读窗改派到仍有效的 U
  const reassigned = await wb.assignReadWindow({ use: 'full', ticketId: 'full-U-j2' });
  assert.equal(reassigned.ticketId, 'full-U-j2');
  assert.deepEqual(wb.data().readback, { ticket: 'full-U-j2', tile: 'U', mount: 'j2', window: 'full' });
  // 已废止票不能再交读窗
  await assert.rejects(wb.assignReadWindow({ use: 'full', ticketId: 'full-A-j1-combined' }),
    e => e.code === 'TICKET_NOT_EFFECTIVE');
});

test('来源不明片：证据齐全也不能签资格；可实到后中途撤回并释放工位', async (t) => {
  const { wb } = await freshWorkbench(t);
  const v = await wb.arrangeReview({
    id: 'appt-V', project: 'checkV', plate: 'V', window: 'full', probe: 'independent',
    start: 9, duration: 3, submitCommand: false,
  });
  assert.equal(v.identityUnknown, true);
  injectFact(wb, {
    factKey: 'test:v', station: 'test', source: 'test', key: 'check-v', kind: 'pointReport', minute: 10,
    tile: 'V', mount: 'unknown', epoch: 1, probe: 'independent',
    points: [[0, 0], [0, 1], [1, 0], [1, 1]],
  });
  v.evidenceFactKeys.push('test:v');
  await wb.book.persist();
  await assert.rejects(wb.finishReview({ appointmentId: 'appt-V' }), e => e.code === 'IDENTITY_UNKNOWN');

  await wb.markArrival({ appointmentId: 'appt-V', minute: 10 });
  const withdrawn = await wb.withdrawReview({ appointmentId: 'appt-V', reason: '来源不明，中途撤回' });
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(wb.board().reviewSlot.occupied, false);
  // 已撤回不能再登记实到/重复撤回
  await assert.rejects(wb.markArrival({ appointmentId: 'appt-V' }), e => e.code === 'APPOINTMENT_CLOSED');
  await assert.rejects(wb.withdrawReview({ appointmentId: 'appt-V' }), e => e.code === 'APPOINTMENT_NOT_ACTIVE');
  // 确认身份后可重新安排并闭环
  await wb.confirmPlateIdentity({ plate: 'V', mount: 'j4', orientation: '0' });
  const v2 = await wb.arrangeReview({
    id: 'appt-V2', project: 'checkV', plate: 'V', mount: 'j4', window: 'full', probe: 'independent',
    start: 14, duration: 3, submitCommand: false,
  });
  assert.equal(v2.identityUnknown, false);
});

test('排程冲突抛 SLOT_CONFLICT 并自动排队；改约遵守占用', async (t) => {
  const { wb } = await freshWorkbench(t);
  await wb.arrangeReview({ id: 'u', project: 'full', plate: 'U', mount: 'j2', start: 9, duration: 3, submitCommand: false });
  await assert.rejects(
    wb.arrangeReview({ id: 'v', project: 'checkV', plate: 'V', start: 9, duration: 3, submitCommand: false }),
    e => e.code === 'SLOT_CONFLICT',
  );
  assert.equal(wb.data().queue.length, 1);
  // 强制入账可制造碰撞，供 reconcile 合并
  const dup = await wb.arrangeReview({
    id: 'u-dup', project: 'full', plate: 'U', mount: 'j2', start: 10, duration: 3, force: true, submitCommand: false,
  });
  assert.equal(dup.start, 10);
  assert.equal(wb.board().collisions.length, 1);
  // 普通改约到空闲段成功；改到冲突段失败
  await wb.rescheduleReview({ appointmentId: 'u', start: 14 });
  assert.equal(wb.book.requireAppointment('u').start, 14);
  await assert.rejects(wb.rescheduleReview({ appointmentId: 'u-dup', start: 14 }), e => e.code === 'SLOT_CONFLICT');
});

test('组合签票在回证不全/装位不一致时被规则阻断', async (t) => {
  const { wb } = await freshWorkbench(t);
  await wb.startTransport({ id: 'T13', tile: 'A', mount: 'j1' });
  const center = await wb.arrangeReview({
    id: 'c', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1',
    window: 'full', probe: 'p-center', start: 14, duration: 3, submitCommand: false,
  });
  injectFact(wb, {
    factKey: 'test:c', station: 'test', source: 'test', key: 'center-a', kind: 'pointReport',
    tile: 'A', mount: 'j1', epoch: 1, probe: 'p-center', points: [[1, 0], [1, 1]],
  });
  center.evidenceFactKeys.push('test:c');
  await wb.book.persist();
  await wb.finishReview({ appointmentId: 'c' });
  await assert.rejects(wb.signCombined({ transportId: 'T13', centerAppointmentId: 'c' }),
    e => e.code === 'COMBINED_NOT_SIGNABLE');
  // 只有离场没有实收仍不可签，且阻断明细点名缺南站进回证
  wb.data().transports.T13.receipts.depart = { proof: 'out-A' };
  await wb.book.persist();
  await assert.rejects(wb.signCombined({ transportId: 'T13', centerAppointmentId: 'c' }), (e) => {
    assert.equal(e.code, 'COMBINED_NOT_SIGNABLE');
    assert.ok(e.details.evaluation.problems.some(p => p.code === 'MISSING_SOUTH_ENTRY'));
    return true;
  });
});
