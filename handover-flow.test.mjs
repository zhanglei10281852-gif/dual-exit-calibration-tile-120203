import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';
import { Workbench } from './handover/workbench.mjs';
import { loadInputs } from './handover/duty-book.mjs';
import { INPUTS_DIR, tempRunDir } from './handover/sim-harness.mjs';
import { bootWorld, runHappyFlow, verifyHappy, runReconnectFlow } from './handover/scenario.mjs';

test('双站模拟台联调：标准接续剧本全部规程不变量通过，值班簿可重开', async (t) => {
  const runDir = await tempRunDir('handover-flow-');
  const world = await bootWorld(runDir);
  t.after(async () => {
    await world.pair.stop();
    await rm(runDir, { recursive: true, force: true });
  });

  const flow = await runHappyFlow(world.wb);
  const problems = verifyHappy(world.wb, flow);
  assert.deepEqual(problems, [], '规程核验问题：\n' + problems.join('\n'));

  // 关键业务事实的直接断言
  const d = world.wb.data();
  assert.equal(d.tickets.corner.status, 'effective');
  assert.equal(d.tickets['full-U-j2'].kind, 'independent');
  assert.equal(d.tickets['full-A-j1-combined'].kind, 'combined');
  assert.equal(d.tickets['full-A-j1-combined'].status, 'superseded');
  assert.equal(d.receipts['received-j1'].count, 2, '同一实收回证重投应累计但只建一份凭据');
  assert.equal(d.receipts['received-j1'].duplicateDeliveries.length, 1);
  assert.equal(d.queue.some(q => q.plate === 'V' && (q.status === 'queued' || q.status === 'promoted')), true);
  assert.equal(d.appointments['appt-V-late'].status, 'withdrawn');
  assert.equal(world.wb.board().reviewSlot.occupied, false);

  // 值班簿落盘后，新进程式的新 Workbench 实例能加载全部状态（工具重启不丢依赖）
  const inputs = await loadInputs(INPUTS_DIR);
  const reopened = await Workbench.open({ bookFile: world.bookFile, inputs, devices: world.pair.urls });
  assert.equal(reopened.data().tickets['full-A-j1-combined'].status, 'superseded');
  const trace = reopened.traceTicket('full-A-j1-combined');
  const refs = trace.graph.nodes.map(n => n.ref);
  for (const expected of ['corner', 'T13', 'appt-A-center', 'A:j1:e1', 'south:center-a']) {
    assert.ok(refs.includes(expected) || trace.graph.edges.some(e => JSON.stringify(e).includes(expected)),
      `依赖图应包含 ${expected}`);
  }

  // 旧边角票在换定标后仍只查 short@j1，且解释文本明确禁止整窗化
  const q = reopened.queryTicket('corner');
  assert.equal(q.window, 'short');
  assert.equal(q.mount, 'j1');
  assert.match(q.interpretation, /不得把这张旧票解释成整窗/);

  // 读窗最终改派回独立 U，生产线不受 j1 变更影响
  assert.deepEqual(reopened.data().readback, { ticket: 'full-U-j2', tile: 'U', mount: 'j2', window: 'full' });
});

test('碰撞+设备重启+重连对账：确认票↔装位依赖，合并重复预约并真正释放复验位', async (t) => {
  const runDir = await tempRunDir('handover-reconnect-');
  const world = await bootWorld(runDir);
  t.after(async () => {
    await world.pair.stop();
    await rm(runDir, { recursive: true, force: true });
  });

  const result = await runReconnectFlow(world.wb);
  assert.deepEqual(result.problems, [], '重连演练问题：\n' + result.problems.join('\n'));
  const d = world.wb.data();
  assert.equal(d.tickets['full-U-j2'].status, 'effective');
  assert.equal(d.tickets['full-A-j1-combined'].status, 'superseded');
  assert.equal(d.appointments['appt-A-center-stale'].status, 'merged');
  assert.equal(d.appointments['appt-A-center-stale'].mergedInto, 'appt-A-center');
  assert.equal(d.appointments['appt-V-after-reconnect'].status, 'withdrawn');
  assert.equal(world.wb.board().reviewSlot.occupied, false);

  // 设备命令记录跨重启保留：U 的 full-review 已 observed 并绑定 check-u 回证
  const uCmd = d.deviceCommands.south['cmd-u'];
  assert.equal(uCmd.phase, 'observed');
  assert.equal(uCmd.receipt, 'check-u');
  // 新 boot 游标推进到 boot=2：center-a 为 seq1，随后 j2-real 接线变更为 seq2
  assert.equal(d.cursors.south.boot, 2);
  assert.equal(d.cursors.south.after, 2);
  const centerFact = d.facts['south:center-a'];
  assert.ok(centerFact.generations.some(g => g.boot === 2 && g.seq === 1));
});

test('设备 409 代次冲突可被同步循环自动消化（重启后旧游标不再报错）', async (t) => {
  const runDir = await tempRunDir('handover-boot-');
  const world = await bootWorld(runDir);
  t.after(async () => {
    await world.pair.stop();
    await rm(runDir, { recursive: true, force: true });
  });
  await world.wb.arrangeReview({
    id: 'appt-x', project: 'full', plate: 'U', mount: 'j2', window: 'full', probe: 'independent',
    start: 9, duration: 3, submitCommand: false,
  });
  await world.wb.submitDeviceAction('south', 'full-review', 'U', 'cmd-boot-u');
  await world.wb.device('south').panelReport('check-u', 'cmd-boot-u');
  await world.wb.sync({ stations: ['south'] });
  assert.equal(world.wb.data().cursors.south.boot, 1);
  await world.wb.device('south').panelReboot();
  // 用旧游标状态模拟：直接把游标拨回 boot=1/after=0 再同步，应通过 409 重置
  world.wb.data().cursors.south = { boot: 1, after: 0 };
  await world.wb.book.persist();
  const summary = await world.wb.sync({ stations: ['south'] });
  assert.equal(summary.south.boot, 2);
  assert.ok(summary.south.notes.some(n => n.includes('boot=2')));
});
