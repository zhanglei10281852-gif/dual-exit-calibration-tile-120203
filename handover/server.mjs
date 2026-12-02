// 值班工作台 HTTP 服务：给值班人员的可视化总览与正式办理接口，
// 同时代理演练面板（报告重送/重启），便于用两个模拟台 + 值班簿联调。

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DomainError } from './domain.mjs';

const UI_FILE = fileURLToPath(new URL('./ui.html', import.meta.url));

function statusFor(error) {
  if (error instanceof DomainError) {
    if (error.code.endsWith('_NOT_FOUND') || error.code === 'TICKET_NOT_FOUND' || error.code === 'APPOINTMENT_NOT_FOUND' || error.code === 'TRANSPORT_NOT_FOUND') return 404;
    if (['SLOT_CONFLICT', 'APPOINTMENT_CLOSED', 'APPOINTMENT_NOT_ACTIVE', 'TICKET_NOT_EFFECTIVE',
      'COMBINED_NOT_SIGNABLE', 'REVIEW_NOT_COMPLETE', 'IDENTITY_UNKNOWN', 'MOUNT_SUPERSEDED',
      'DEVICE_COMMAND_CONFLICT', 'CENTER_NOT_READY', 'CENTER_APPOINTMENT_MISSING', 'CORNER_TICKET_MISSING'].includes(error.code)) return 409;
    return 400;
  }
  if (error?.status) return error.status >= 400 && error.status < 600 ? error.status : 502;
  return 500;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64_000) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const ACTIONS = {
  restrict: (wb, b) => wb.recordRestriction(b),
  'start-transport': (wb, b) => wb.startTransport(b),
  'device-command': (wb, b) => wb.submitDeviceAction(b.station, b.verb, b.subject, b.id, { actor: b.actor }),
  receive: (wb, b) => wb.receiveActual(b),
  arrange: (wb, b) => wb.arrangeReview(b),
  arrive: (wb, b) => wb.markArrival(b),
  withdraw: (wb, b) => wb.withdrawReview(b),
  reschedule: (wb, b) => wb.rescheduleReview(b),
  finish: (wb, b) => wb.finishReview(b),
  'sign-combined': (wb, b) => wb.signCombined(b),
  'assign-read': (wb, b) => wb.assignReadWindow(b),
  return: (wb, b) => wb.returnPlate(b),
  reconcile: wb => wb.reconcile(),
  'record-alignment': (wb, b) => wb.recordAlignment(b),
  'confirm-identity': (wb, b) => wb.confirmPlateIdentity(b),
  'plan-event': async (wb, b) => { wb.recordPlanEvent(b.event); await wb.book.persist(); return { logged: b.event }; },
};

export function createWorkbenchServer(wb) {
  let uiCache = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        uiCache ??= await readFile(UI_FILE, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(uiCache);
        return;
      }
      if (req.method === 'GET' && path === '/api/health') {
        sendJson(res, 200, { ok: true, time: new Date().toISOString(), devices: await wb.deviceStatus() });
        return;
      }
      if (req.method === 'GET' && path === '/api/board') {
        sendJson(res, 200, wb.board());
        return;
      }
      if (req.method === 'GET' && path === '/api/book') {
        sendJson(res, 200, wb.data());
        return;
      }
      let m;
      if (req.method === 'GET' && (m = path.match(/^\/api\/tickets\/([^/]+)$/))) {
        sendJson(res, 200, wb.queryTicket(decodeURIComponent(m[1])));
        return;
      }
      if (req.method === 'GET' && (m = path.match(/^\/api\/uses\/([^/]+)$/))) {
        sendJson(res, 200, wb.queryUse(decodeURIComponent(m[1])));
        return;
      }
      if (req.method === 'GET' && path === '/api/affected') {
        sendJson(res, 200, { lastImpact: wb.data().lastAlignmentImpact ?? null, alignments: wb.data().alignments });
        return;
      }
      if (req.method === 'POST' && path === '/api/sync') {
        const body = await readBody(req);
        sendJson(res, 200, await wb.sync({ stations: body.stations ?? ['north', 'south'] }));
        return;
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/panel\/(north|south)\/report$/))) {
        const body = await readBody(req);
        const posted = await wb.device(m[1]).panelReport(body.key, body.command ?? null);
        const sync = await wb.sync({ stations: [m[1]] });
        sendJson(res, 200, { posted, sync });
        return;
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/panel\/(north|south)\/reboot$/))) {
        const body = await wb.device(m[1]).panelReboot();
        sendJson(res, 200, { rebooted: body });
        return;
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/actions\/([^/]+)$/))) {
        const action = ACTIONS[m[1]];
        if (!action) { sendJson(res, 404, { error: { code: 'UNKNOWN_ACTION', message: `未知办理动作 ${m[1]}` } }); return; }
        const body = await readBody(req);
        const result = await action(wb, body);
        sendJson(res, 200, { ok: true, action: m[1], result, board: wb.board() });
        return;
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `路径不存在：${req.method} ${path}` } });
    } catch (error) {
      const status = statusFor(error);
      sendJson(res, status, { error: { code: error.code ?? 'INTERNAL', message: error.message, details: error.details ?? error.body ?? null } });
    }
  });
  return server;
}

export function listen(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ port: server.address().port, url: `http://${host}:${server.address().port}` }));
  });
}
