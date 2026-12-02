// 联调辅助：以独立状态文件启动两台 field-sim 模拟台，并在结束时回收子进程。
// 端口传 0，模拟器在 stdout 首行打印 {url, source}。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const SIM_ENTRY = join(REPO_ROOT, 'field-sim.mjs');
export const INPUTS_DIR = join(REPO_ROOT, 'inputs');

export async function tempRunDir(prefix = 'handover-run-') {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const down = once(child, 'exit');
  child.kill('SIGTERM');
  await down;
}

export async function startSim(configName, statePath, { children = null } = {}) {
  const configFile = join(INPUTS_DIR, configName);
  const child = spawn(process.execPath, [SIM_ENTRY, configFile, statePath], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children?.push(child);
  const lines = createInterface({ input: child.stdout });
  const online = once(lines, 'line');
  const stopped = once(child, 'exit').then(([code]) => {
    throw new Error(`模拟设备提前退出（${configName}）：code=${code}`);
  });
  const [line] = await Promise.race([online, stopped]);
  return { child, url: JSON.parse(line).url, configFile, statePath, source: JSON.parse(line).source };
}

export async function startPair(runDir, { keep = false } = {}) {
  await mkdir(runDir, { recursive: true });
  const northState = join(runDir, 'station-a.state.json');
  const southState = join(runDir, 'station-b.state.json');
  const north = await startSim('station-a.json', northState);
  const south = await startSim('station-b.json', southState);
  return {
    runDir, north, south,
    urls: { north: north.url, south: south.url },
    async stop() {
      await Promise.all([stopChild(north.child), stopChild(south.child)]);
      if (!keep) await rm(runDir, { recursive: true, force: true });
    },
  };
}
