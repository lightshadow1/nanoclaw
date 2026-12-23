// Replays one scheduled task with a chosen model inside a sandboxed copy of the project.
// run.sh starts it with cwd = <run>/project and HOME = <run>/home, so every path the
// container runner mounts (repo, DB, IPC, and the vault via ~/vaults) resolves inside
// the copy: nothing reaches the live DB, the synced vault or Telegram.
// Usage: node replay.mjs <task-id> <model-route-json> <out-dir>
import fs from 'fs';
import path from 'path';

if (!process.cwd().includes('/model-eval/') || !(process.env.HOME || '').includes('/model-eval/')) {
  throw new Error('replay.mjs runs only inside a model-eval sandbox (cwd and HOME)');
}

const [taskId, routeJson, outDir] = process.argv.slice(2);
const route = JSON.parse(routeJson);
const load = (file) => import(path.resolve('dist', file));
const { MAIN_GROUP_FOLDER, DATA_DIR } = await load('config.js');
const { initDatabase, getTaskById, getAllTasks, getAllRegisteredGroups } = await load('db.js');
const { runContainerAgent, writeTasksSnapshot, buildVolumeMounts } = await load('container-runner.js');
const { resolveSkillBindings } = await load('skill-catalog.js');
const { resolveTaskCapabilityProfile } = await load('task-capability-profiles.js');

initDatabase();
const task = getTaskById(taskId);
if (!task) throw new Error(`Unknown task ${taskId}`);
const group = Object.values(getAllRegisteredGroups()).find((g) => g.folder === task.group_folder);
const profile = resolveTaskCapabilityProfile(task.capability_profile);
const isMain = task.group_folder === MAIN_GROUP_FOLDER;

// Every host path the container will mount must resolve (through symlinks and ~) inside this run.
const sandbox = fs.realpathSync(path.dirname(process.cwd())) + path.sep;
for (const m of buildVolumeMounts(group, isMain, profile.name)) {
  const real = fs.existsSync(m.hostPath) ? fs.realpathSync(m.hostPath) : path.resolve(m.hostPath);
  if (!real.startsWith(sandbox)) throw new Error(`mount ${m.containerPath} escapes the sandbox: ${real}`);
}

// Same task snapshot the scheduler writes before each run.
writeTasksSnapshot(task.group_folder, isMain, getAllTasks().map((t) => ({
  id: t.id, groupFolder: t.group_folder, prompt: t.prompt, schedule_type: t.schedule_type,
  schedule_value: t.schedule_value, status: t.status, next_run: t.next_run,
  capability_profile: t.capability_profile, skills: t.skills, max_runtime_ms: t.max_runtime_ms,
})));

const results = [];
const usage = [];
let closeTimer;
const started = Date.now();
const output = await runContainerAgent(
  group,
  {
    prompt: task.prompt, modelRoute: route, groupFolder: task.group_folder, chatJid: task.chat_jid,
    isMain, isScheduledTask: true, capabilityProfile: profile.name,
    skills: resolveSkillBindings(task.skills), absoluteTimeoutMs: task.max_runtime_ms ?? undefined,
    taskId: task.id,
  },
  () => {},
  async (o) => {
    if (o.usage) usage.push(o.usage);
    usage.push(...(o.classificationUsage || []));
    if (o.result) {
      results.push(o.result);
      // Like the scheduler: close the container 10 s after a result instead of idling 30 min.
      closeTimer ??= setTimeout(() => {
        const dir = path.join(DATA_DIR, 'ipc', task.group_folder, 'input');
        fs.mkdirSync(dir, { recursive: true });
        // The agent can rewrite this folder mid-run; never follow it out of the sandbox.
        if (fs.realpathSync(dir).startsWith(sandbox)) fs.writeFileSync(path.join(dir, '_close'), '');
        else console.error(`not closing: ${dir} now resolves outside the sandbox`);
      }, 10000);
    }
  },
);
clearTimeout(closeTimer);

const costUsd = usage.reduce(
  (sum, u) => sum + Object.values(u.models).reduce((s, m) => s + (m.costUSD || 0), 0), 0);
fs.writeFileSync(path.join(outDir, 'prompt.md'), task.prompt);
fs.writeFileSync(path.join(outDir, 'result.md'), results.join('\n\n---\n\n'));
fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({
  taskId, route, status: output.status, error: output.error ?? null,
  durationMs: Date.now() - started, costUsd,
  models: [...new Set(usage.flatMap((u) => Object.keys(u.models)))],
}, null, 2));
process.exit(0);
