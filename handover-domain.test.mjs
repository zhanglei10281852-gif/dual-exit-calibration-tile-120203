import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  pointKey, rotateGridPoint, findBookingSlots, detectSlotCollisions,
  verifyWindowChain, evaluateCombinedContinuation, affectedByAlignmentChange,
  reviewSlotStatus, appointmentHoldsSlot,
} from './handover/domain.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const inputs = JSON.parse(await readFile(new URL('./inputs/case.json', import.meta.url), 'utf8'));
const views = inputs.views;

test('物理坏点键与网格旋转映射', () => {
  assert.equal(pointKey('A', [1, 1]), 'A:1:1');
  assert.deepEqual(rotateGridPoint([0, 0], 90, 2), [0, 1]);
  assert.deepEqual(rotateGridPoint([1, 1], 90, 2), [1, 0]);
  assert.deepEqual(rotateGridPoint([0, 1], 180, 2), [1, 0]);
  assert.throws(() => rotateGridPoint([0, 0], 45, 2), e => e.code === 'BAD_ORIENTATION');
});

test('唯一复验位排程：时段拟合、占用冲突、完成即释放、强制起点校验', () => {
  const spans = [[9, 12], [14, 18]];
  assert.deepEqual(findBookingSlots(spans, 3, [], 9).map(s => [s.start, s.end]), [[9, 12]]);
  assert.deepEqual(findBookingSlots(spans, 3, [], 14).map(s => [s.start, s.end]), [[14, 17]]);
  // 15 起点 duration3 → 18 结束，恰好落在 [14,18]
  assert.deepEqual(findBookingSlots(spans, 3, [], 15).map(s => [s.start, s.end]), [[15, 18]]);
  // 16 起点会超出 18
  assert.equal(findBookingSlots(spans, 3, [], 16).length, 0);
  // U 安排 [9,12] 活跃时，V 同段冲突
  const u = { id: 'U', start: 9, end: 12, status: 'arranged' };
  assert.equal(findBookingSlots(spans, 3, [u], 9).length, 0);
  // U 已完成 → 不再阻挡（工位真正释放）
  const uDone = { id: 'U', start: 9, end: 12, status: 'completed' };
  assert.equal(findBookingSlots(spans, 3, [uDone], 9).length, 1);
  // 裸区间对象始终视为占用
  assert.equal(findBookingSlots(spans, 3, [{ start: 14, end: 17 }], 14).length, 0);
  // 最早可行解跳过被占段
  const slots = findBookingSlots(spans, 3, [u], null);
  assert.deepEqual(slots[0], { start: 14, end: 17, spanIndex: 1 });
  assert.throws(() => findBookingSlots(spans, 0, []), e => e.code === 'BAD_DURATION');
});

test('碰撞分组：重叠预约聚成一组，不重叠不分组', () => {
  const appts = [
    { id: 'a', start: 14, end: 17, status: 'arranged', chainKey: 'c1' },
    { id: 'b', start: 15, end: 18, status: 'arrived', chainKey: 'c1' },
    { id: 'u', start: 9, end: 12, status: 'completed' },
    { id: 'c', start: 9, end: 12, status: 'arranged' },
  ];
  const groups = detectSlotCollisions(appts);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map(a => a.id).sort(), ['a', 'b']);
  assert.ok(!appointmentHoldsSlot(appts[2]));
  assert.ok(appointmentHoldsSlot(appts[3]));
});

test('窗口覆盖：短窗证据齐全；旧视野对 A 整窗缺坐标且共享坏点重复', () => {
  const shortChain = [
    { factKey: 's0', tile: 'A', mount: 'j1', epoch: 1, point: [0, 0], result: 'ok' },
    { factKey: 's1', tile: 'A', mount: 'j1', epoch: 1, point: [0, 1], result: 'ok' },
  ];
  const short = verifyWindowChain({ tile: 'A', mount: 'j1', epoch: 1, windowName: 'short', views, chainEvidence: shortChain, knownDefects: inputs ? {} : {} });
  assert.equal(short.complete, true);

  const legacyFull = [
    { factKey: 'o0', tile: 'A', mount: 'j1', point: [0, 0], result: 'ok' },
    { factKey: 'o1', tile: 'A', mount: 'j1', point: [0, 1], result: 'ok' },
    { factKey: 'o2', tile: 'A', mount: 'j1', point: [1, 1], result: 'bad-shared' },
    { factKey: 'o3', tile: 'A', mount: 'j1', point: [1, 1], result: 'bad-shared' },
  ];
  const defects = { 'A:1:1': { pointKey: 'A:1:1', reportCount: 2, shared: true } };
  const full = verifyWindowChain({ tile: 'A', mount: 'j1', windowName: 'full', views, chainEvidence: legacyFull, knownDefects: defects });
  assert.equal(full.complete, false);
  assert.deepEqual(full.missing, [[1, 0]]);
  assert.equal(full.perCoord.find(c => c.key === 'A:1:1').status, 'blocked-bad-point');
  assert.equal(full.sharedDedup[0].distinctReports, 2);
  assert.equal(full.sharedDedup[0].countedPhysicalPoints, 1);
});

test('组合链：corner 短窗 + p-center 另一种探头补底行 → 整窗完整并带去重提示', () => {
  const cornerVerdict = verifyWindowChain({
    tile: 'A', mount: 'j1', windowName: 'short', views,
    chainEvidence: [
      { factKey: 'seed:case-obs-0', tile: 'A', mount: 'j1', point: [0, 0], result: 'ok' },
      { factKey: 'seed:case-obs-1', tile: 'A', mount: 'j1', point: [0, 1], result: 'ok' },
    ],
  });
  const centerVerdict = verifyWindowChain({
    tile: 'A', mount: 'j1', windowName: 'full', views,
    chainEvidence: [{ factKey: 'south:center-a', tile: 'A', mount: 'j1', points: [[1, 0], [1, 1]], probe: 'p-center' }],
  });
  // 补测自身按 probeCoverage 评估时由 Workbench 传 coords；这里直接验证整窗链合并语义：
  const merged = verifyWindowChain({
    tile: 'A', mount: 'j1', windowName: 'full', views,
    chainEvidence: [
      { factKey: 'seed:case-obs-0', tile: 'A', mount: 'j1', point: [0, 0], result: 'ok' },
      { factKey: 'seed:case-obs-1', tile: 'A', mount: 'j1', point: [0, 1], result: 'ok' },
      { factKey: 'south:center-a', tile: 'A', mount: 'j1', points: [[1, 0], [1, 1]], probe: 'p-center' },
    ],
    knownDefects: { 'A:1:1': { reportCount: 3, shared: true } },
  });
  assert.equal(merged.complete, true);
  assert.equal(merged.perCoord.find(c => c.key === 'A:1:1').status, 'covered');

  const ok = evaluateCombinedContinuation({
    tile: 'A',
    cornerTicket: { id: 'corner', status: 'effective', window: 'short' },
    cornerVerdict, centerVerdict: { complete: true, perCoord: merged.perCoord.filter(c => c.key.startsWith('A:1')), sharedDedup: [] },
    views, receipts: { pack: true, depart: true, receive: true }, sameMount: true, alignmentOpen: true,
    alternateProbe: 'p-center', centerProbe: 'p-center',
  });
  assert.equal(ok.signable, true, JSON.stringify(ok.problems));

  const missingReceipt = evaluateCombinedContinuation({
    tile: 'A', cornerTicket: { id: 'corner', status: 'effective', window: 'short' },
    cornerVerdict, centerVerdict: { complete: true, perCoord: [], sharedDedup: [] },
    views, receipts: { pack: true, depart: true, receive: false }, sameMount: true, alignmentOpen: true,
    alternateProbe: 'p-center', centerProbe: 'p-center',
  });
  assert.equal(missingReceipt.signable, false);
  assert.ok(missingReceipt.problems.some(p => p.code === 'MISSING_SOUTH_ENTRY'));

  const brokenMount = evaluateCombinedContinuation({
    tile: 'A', cornerTicket: { id: 'corner', status: 'effective', window: 'short' },
    cornerVerdict, centerVerdict: { complete: true, perCoord: [], sharedDedup: [] },
    views, receipts: { pack: true, depart: true, receive: true }, sameMount: false, alignmentOpen: false,
    alternateProbe: 'p-center', centerProbe: 'p-center',
  });
  assert.ok(brokenMount.problems.some(p => p.code === 'MOUNT_RELATION_BROKEN'));
  assert.ok(brokenMount.problems.some(p => p.code === 'MOUNT_SUPERSEDED'));

  const wrongProbe = evaluateCombinedContinuation({
    tile: 'A', cornerTicket: { id: 'corner', status: 'effective', window: 'short' },
    cornerVerdict, centerVerdict: { complete: true, perCoord: [], sharedDedup: [] },
    views, receipts: { pack: true, depart: true, receive: true }, sameMount: true, alignmentOpen: true,
    alternateProbe: 'p-center', centerProbe: 'independent',
  });
  assert.ok(wrongProbe.problems.some(p => p.code === 'PROBE_NOT_ALTERNATE'));

  // 原站只给封装回证、未给离场回证时，“封装或离场”满足出港证明，签票仍可进行（带补证提示）
  const packOnly = evaluateCombinedContinuation({
    tile: 'A', cornerTicket: { id: 'corner', status: 'effective', window: 'short' },
    cornerVerdict, centerVerdict: { complete: true, perCoord: merged.perCoord.filter(c => c.key.startsWith('A:1')), sharedDedup: [] },
    views, receipts: { pack: true, depart: false, receive: true }, sameMount: true, alignmentOpen: true,
    alternateProbe: 'p-center', centerProbe: 'p-center',
  });
  assert.equal(packOnly.signable, true, JSON.stringify(packOnly.problems));
  assert.ok(packOnly.advisories.some(a => a.code === 'MISSING_DEPART_RECEIPT'));
});

test('换装位影响分析：衍生组合票废止、原始旧票保留、异片独立票不受影响、使用者可追', () => {
  const book = {
    consumer: '接收站值班簿',
    tickets: {
      corner: { id: 'corner', kind: 'original', tile: 'A', mount: 'j1', epoch: 1, status: 'effective' },
      'full-U-j2': { id: 'full-U-j2', kind: 'independent', tile: 'U', mount: 'j2', epoch: 1, status: 'effective' },
      'full-A-j1-combined': { id: 'full-A-j1-combined', kind: 'combined', tile: 'A', mount: 'j1', epoch: 1, status: 'effective' },
    },
    uses: { full: { use: 'full', ticketId: 'full-A-j1-combined', readback: { ticket: 'full-A-j1-combined' } },
      corner: { use: 'corner', ticketId: 'corner' } },
    case: { orders: { corner: { plate: 'A', due: 22 }, full: { purpose: 'full', due: 21 }, checkV: { plate: 'V', due: 21 } } },
    appointments: [{ id: 'appt-A-center', tile: 'A', mount: 'j1', status: 'completed', project: 'full-combined' }],
  };
  const impact = affectedByAlignmentChange(book, { tile: 'A', mount: 'j1', epoch: 1 });
  assert.deepEqual(impact.invalidatedTickets, ['full-A-j1-combined']);
  assert.deepEqual(impact.preservedTickets, ['corner']);
  assert.deepEqual(impact.unaffectedTickets, ['full-U-j2']);
  assert.ok(impact.affectedUsers.some(u => u.kind === 'read-window-use' && u.use === 'full'));
  assert.ok(impact.affectedUsers.some(u => u.kind === 'order' && u.orderId === 'full'));
  // 已完成的中心预约不再作为活跃受影响工位
  assert.ok(!impact.affectedUsers.some(u => u.kind === 'review-appointment'));
});

test('reviewSlotStatus 汇总占用、排队与最早可行段', () => {
  const book = {
    appointments: [
      { id: 'U', start: 9, end: 12, status: 'arranged', project: 'full', plate: 'U' },
      { id: 'C', start: 14, end: 17, status: 'completed', project: 'center', plate: 'A' },
    ],
    queue: [{ id: 'q1', status: 'queued', project: 'checkV', plate: 'V' }],
  };
  const s = reviewSlotStatus(book, [[9, 12], [14, 18]]);
  assert.equal(s.occupied, true);
  assert.equal(s.holders.length, 1);
  assert.equal(s.holders[0].id, 'U');
  assert.equal(s.queue.length, 1);
  assert.deepEqual(s.nextSlots[0], { start: 14, end: 17, spanIndex: 1 });
  assert.equal(s.earliestFree, 12);
});
