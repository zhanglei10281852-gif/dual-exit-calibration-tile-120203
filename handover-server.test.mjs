import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Workbench } from './handover/workbench.mjs';
import { createWorkbenchServer, listen } from './handover/server.mjs';
import { INPUTS_DIR } from './handover/sim-harness.mjs';

async function startHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), 'handover-server-'));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const wb = await Workbench.open({ bookFile: join(dir, 'book.json'), inputsDir: INPUTS_DIR });
  const server = createWorkbenchServer(wb);
  const info = await listen(server, 0, '127.0.0.1');
  return { wb, server, url: info.url };
}

test('值班台页面与总览 API 可用，初始读窗为旧边角票', async (t) => {
  const { url } = await startHarness(t);
  const html = await (await fetch(url + '/')).text();
  assert.match(html, /接续值班台/);
  assert.match(html, /唯一复验位/);

  const board = await (await fetch(url + '/api/board')).json();
  assert.equal(board.readback.ticket, 'corner');
  assert.equal(board.readback.window, 'short');
  assert.equal(board.reviewSlot.occupied, false);
  // southDock 资料是单区间 [13,14]，board 必须归一化成区间列表供页面渲染
  assert.deepEqual(board.dock.spans, [[13, 14]]);
  assert.ok(Array.isArray(board.reviewSlot.spans) && board.reviewSlot.spans[0][0] === 9);

  const health = await (await fetch(url + '/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.devices.north.configured, false);
});

test('HTTP 办理链路：预约、冲突 409、实到、撤回、旧票查询、未知动作 404', async (t) => {
  const { url } = await startHarness(t);
  const post = (path, body) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });

  let res = await post('/api/actions/arrange', {
    id: 'http-u', project: 'full', plate: 'U', mount: 'j2', window: 'full', probe: 'independent',
    start: 9, duration: 3,
  });
  assert.equal(res.status, 200);
  const arranged = await res.json();
  assert.equal(arranged.result.status, 'arranged');
  assert.equal(arranged.board.reviewSlot.holders[0].id, 'http-u');

  res = await post('/api/actions/arrange', { project: 'checkV', plate: 'V', start: 9, duration: 3 });
  assert.equal(res.status, 409);
  const conflict = await res.json();
  assert.equal(conflict.error.code, 'SLOT_CONFLICT');
  assert.ok(conflict.error.details.holders.length >= 1);

  res = await post('/api/actions/arrive', { appointmentId: 'http-u', minute: 11 });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.status, 'arrived');

  res = await post('/api/actions/withdraw', { appointmentId: 'http-u', reason: 'HTTP 联调撤回' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.status, 'withdrawn');
  const board = await (await fetch(url + '/api/board')).json();
  assert.equal(board.reviewSlot.occupied, false);

  const ticket = await (await fetch(url + '/api/tickets/corner')).json();
  assert.equal(ticket.window, 'short');
  assert.match(ticket.interpretation, /不得把这张旧票解释成整窗|不得把旧票解释成整窗/);

  res = await post('/api/actions/no-such-action', {});
  assert.equal(res.status, 404);

  // 坏 JSON / 未知片返回 400
  res = await post('/api/actions/arrange', { project: 'x', plate: 'NOPE', start: 9 });
  assert.equal(res.status, 400);
  const bad = await res.json();
  assert.equal(bad.error.code, 'UNKNOWN_PLATE');
});

test('sync 端点在未配置设备时返回跳过摘要而不是 500', async (t) => {
  const { url } = await startHarness(t);
  const res = await fetch(url + '/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 200);
  const summary = await res.json();
  assert.equal(summary.north.configured, false);
  assert.equal(summary.south.configured, false);
});
