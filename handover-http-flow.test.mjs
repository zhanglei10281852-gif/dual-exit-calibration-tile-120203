import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startPair } from './handover/sim-harness.mjs';
import { Workbench } from './handover/workbench.mjs';
import { loadInputs } from './handover/duty-book.mjs';
import { createWorkbenchServer, listen } from './handover/server.mjs';
import { INPUTS_DIR } from './handover/sim-harness.mjs';

test('HTTP 值班台 + 面板代理驱动两台模拟台完成全流程', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'handover-http-flow-'));
  const pair = await startPair(dir);
  const inputs = await loadInputs(INPUTS_DIR);
  const wb = await Workbench.open({ bookFile: join(dir, 'book.json'), inputs, devices: pair.urls });
  const server = createWorkbenchServer(wb);
  const info = await listen(server, 0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await pair.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const B = info.url;
  const post = async (p, body, expected = 200) => {
    const r = await fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const j = await r.json();
    assert.equal(r.status, expected, p + ' -> ' + r.status + ' ' + JSON.stringify(j.error ?? ''));
    return j;
  };
  const get = async p => (await fetch(B + p)).json();

  const html = await (await fetch(B + '/')).text();
  assert.match(html, /接续值班台/);

  await post('/api/actions/restrict', { id: 'restrict-A-short', tile: 'A', mount: 'j1', window: 'short' });
  await post('/api/actions/start-transport', { id: 'T13', tile: 'A', mount: 'j1' });
  await post('/api/actions/device-command', { station: 'north', verb: 'pack', subject: 'A', id: 'cmd-north-pack-T13' });
  await post('/api/actions/device-command', { station: 'north', verb: 'dispatch', subject: 'A', id: 'cmd-north-dispatch-T13' });
  await post('/api/actions/device-command', { station: 'south', verb: 'receive', subject: 'A', id: 'cmd-south-receive-T13' });
  await post('/api/panel/north/report', { key: 'n1' });
  await post('/api/panel/north/report', { key: 'shared-13', command: 'cmd-north-pack-T13' });
  await post('/api/panel/north/report', { key: 'left', command: 'cmd-north-dispatch-T13' });
  const recvProxy = await post('/api/panel/south/report', { key: 'shared-13', command: 'cmd-south-receive-T13' });
  assert.ok(recvProxy.sync.south.ingested.includes('shared-13'));

  await post('/api/actions/arrange', { id: 'appt-U-full', project: 'full', plate: 'U', mount: 'j2', window: 'full', probe: 'independent', start: 9, duration: 3, commandId: 'cmd-south-fullreview-U' });
  // U 仍占着 9–12 时，V 同段请求必须 409 并入队
  const conflict = await post('/api/actions/arrange', { project: 'checkV', plate: 'V', start: 9, duration: 3 }, 409);
  assert.equal(conflict.error.code, 'SLOT_CONFLICT');

  await post('/api/actions/arrive', { appointmentId: 'appt-U-full', minute: 11 });
  await post('/api/panel/south/report', { key: 'check-u', command: 'cmd-south-fullreview-U' });
  const finU = await post('/api/actions/finish', { appointmentId: 'appt-U-full' });
  assert.equal(finU.result.ticket.id, 'full-U-j2');
  await post('/api/actions/assign-read', { use: 'full', ticketId: 'full-U-j2' });

  await post('/api/actions/arrange', { id: 'appt-A-center', project: 'full-combined', kind: 'combined-center', plate: 'A', mount: 'j1', window: 'full', probe: 'p-center', start: 14, duration: 3, commandId: 'cmd-south-center-A' });
  await post('/api/panel/south/report', { key: 'center-a', command: 'cmd-south-center-A' });
  await post('/api/actions/finish', { appointmentId: 'appt-A-center' });
  const comb = await post('/api/actions/sign-combined', { transportId: 'T13', centerAppointmentId: 'appt-A-center' });
  assert.equal(comb.result.ticket.id, 'full-A-j1-combined');
  await post('/api/actions/assign-read', { use: 'full', ticketId: 'full-A-j1-combined' });

  const al = await post('/api/panel/south/report', { key: 'j2-real' });
  assert.ok(al.sync.south.effects.some(e => e.type === 'alignment-changed'));

  const board = await get('/api/board');
  assert.equal(board.tickets.find(t => t.id === 'full-A-j1-combined').status, 'superseded');
  assert.equal(board.alignments.at(-1).affectedCount, 2);
  const corner = await get('/api/tickets/corner');
  assert.equal(corner.window, 'short');
  assert.match(corner.interpretation, /不得把这张旧票解释成整窗/);

  await post('/api/actions/assign-read', { use: 'full', ticketId: 'full-U-j2' });
  const finalBoard = await get('/api/board');
  assert.deepEqual(finalBoard.readback, { ticket: 'full-U-j2', tile: 'U', mount: 'j2', window: 'full' });
  assert.equal(finalBoard.reviewSlot.occupied, false);
});
