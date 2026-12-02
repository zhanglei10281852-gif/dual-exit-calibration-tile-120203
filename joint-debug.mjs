#!/usr/bin/env node
// 双站模拟台 + 接收端值班簿联调入口。
//   node joint-debug.mjs                 跑标准工作日剧本（自动起两台模拟台、临时状态目录）
//   node joint-debug.mjs --drill reconnect   跑碰撞/重启/重连对账/释放工位演练
//   node joint-debug.mjs --keep [--serve 8790]  保留模拟台与值班簿，并可选启动值班台 HTTP 页面
//
// 剧本与测试共用 handover/scenario.mjs；退出码非 0 表示有规程不变量未通过。

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootWorld, runHappyFlow, verifyHappy, runReconnectFlow,
} from './handover/scenario.mjs';
import { createWorkbenchServer, listen } from './handover/server.mjs';

const args = process.argv.slice(2);
const drillIdx = args.indexOf('--drill');
const drill = drillIdx >= 0 && args[drillIdx + 1] === 'reconnect' ? 'reconnect' : 'happy';
const keep = args.includes('--keep');
const serveIdx = args.indexOf('--serve');
const servePort = serveIdx >= 0 ? Number(args[serveIdx + 1] ?? 8790) : null;

function banner(title) {
  console.log('\n' + '='.repeat(72) + '\n' + title + '\n' + '='.repeat(72));
}

function printProblems(problems) {
  if (!problems.length) {
    console.log('✅ 规程核验全部通过：共享坏点去重、装位依赖、回证幂等、排队/撤回、变更追人、工位释放。');
  } else {
    console.log('❌ 核验发现问题：');
    for (const p of problems) console.log('  - ' + p);
  }
}

async function main() {
  const runDir = await mkdtemp(join(tmpdir(), 'handover-joint-'));
  console.log('联调状态目录：' + runDir);
  const world = await bootWorld(runDir);
  const { pair, wb } = world;
  let problems = [];

  try {
    if (drill === 'happy') {
      banner('标准剧本：原站试测/限制/托运 → 南站实收/U 独立开线/A 组合接续/换定标追人');
      const flow = await runHappyFlow(wb);
      problems = verifyHappy(wb, flow);
      console.log('关键编号：' + JSON.stringify(flow.ids, null, 2));
      console.log('V 首段撞位：' + (flow.vConflict ? `${flow.vConflict.code}（已排队）` : '未发生'));
      console.log('重复实收：正式重复办理=' + flow.duplicateSubmit + '，重复事件留痕=' + flow.duplicateRedeliveries + ' 条');
      console.log('接线变更影响：废止=' + (flow.alignmentEffect?.invalidatedTickets ?? []).join(',')
        + '；受影响使用者=' + (flow.alignmentEffect?.affectedUsers?.length ?? 0));
      console.log('变更后 readback：' + JSON.stringify(flow.reassignedReadback));
    } else {
      banner('恢复演练：独立测试与途中补测碰撞 → 南站重启 → 重连对账确认票↔装位 → 释放复验位');
      const result = await runReconnectFlow(wb);
      problems = result.problems;
      console.log('reconcile：' + JSON.stringify({
        completed: result.reconcile.completed,
        issuedTickets: result.reconcile.issuedTickets,
        merged: result.reconcile.merged,
        stillHeld: result.reconcile.stillHeld.map(a => a.id),
        notes: result.reconcile.synced.south?.notes,
      }, null, 2));
      console.log('组合票：' + result.combinedId);
    }

    printProblems(problems);

    let serverInfo = null;
    let server = null;
    if (servePort) {
      server = createWorkbenchServer(wb);
      serverInfo = await listen(server, servePort, '127.0.0.1');
      console.log('\n值班台页面：' + serverInfo.url);
      console.log('（页面“演练面板”可继续手动重送报告/重启；Ctrl+C 结束）');
    }

    if (keep || servePort) {
      console.log('\n模拟台地址：north=' + pair.urls.north + '  south=' + pair.urls.south);
      console.log('值班簿文件：' + world.bookFile);
      const shutdown = async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await pair.stop();
        process.exit(problems.length ? 1 : 0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      // 保活
      await new Promise(() => {});
    }
    await pair.stop();
    process.exit(problems.length ? 1 : 0);
  } catch (error) {
    console.error('联调运行失败：', error);
    await pair.stop().catch(() => {});
    process.exit(1);
  }
}

main();
