import { randomUUID } from 'node:crypto';

const MAX_HISTORY = 30;
const MAX_LOGS = 200;

export class TaskQueue {
  constructor() {
    this.tasks = new Map();
  }

  list(instanceId) {
    return [...this.tasks.values()]
      .filter((t) => !instanceId || t.instanceId === instanceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => this.serialize(t));
  }

  hasActive(instanceId) {
    for (const task of this.tasks.values()) {
      if ((!instanceId || task.instanceId === instanceId) && task.status === 'running') return true;
    }
    return false;
  }

  get(taskId) {
    const task = this.tasks.get(taskId);
    return task ? this.serialize(task) : null;
  }

  serialize(task) {
    return {
      id: task.id,
      instanceId: task.instanceId,
      kind: task.kind,
      title: task.title,
      status: task.status,
      done: task.done,
      total: task.total,
      succeeded: task.succeeded,
      failed: task.failed,
      skipped: task.skipped,
      error: task.error,
      result: task.result,
      logs: task.logs.slice(-50),
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
    };
  }

  start({ instanceId, kind, title, total = 0 }, runner) {
    const id = randomUUID();
    const abort = new AbortController();
    const task = {
      id,
      instanceId,
      kind,
      title,
      status: 'running',
      done: 0,
      total,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      error: '',
      result: null,
      logs: [],
      abort,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.tasks.set(id, task);
    this.trimHistory();

    const ctx = {
      signal: abort.signal,
      log: (message) => {
        task.logs.push({ time: new Date().toISOString(), message: String(message) });
        if (task.logs.length > MAX_LOGS) task.logs.shift();
      },
      progress: ({ done, total: nextTotal, succeeded, failed, skipped } = {}) => {
        if (Number.isInteger(done)) task.done = done;
        if (Number.isInteger(nextTotal)) task.total = nextTotal;
        if (Number.isInteger(succeeded)) task.succeeded = succeeded;
        if (Number.isInteger(failed)) task.failed = failed;
        if (Number.isInteger(skipped)) task.skipped = skipped;
      },
    };

    Promise.resolve()
      .then(() => runner(ctx))
      .then((result) => {
        if (task.status === 'running') {
          task.status = abort.signal.aborted ? 'cancelled' : 'completed';
          task.result = result ?? null;
          task.finishedAt = new Date().toISOString();
        }
      })
      .catch((error) => {
        task.status = abort.signal.aborted ? 'cancelled' : 'failed';
        task.error = error?.message || '任务执行失败。';
        if (error?.upgradeContext) task.result = error.upgradeContext;
        ctx.log(`错误：${task.error}`);
        task.finishedAt = new Date().toISOString();
      });

    return this.serialize(task);
  }

  cancel(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.status === 'running') {
      task.abort.abort();
      task.status = 'cancelled';
      task.finishedAt = new Date().toISOString();
    }
    return true;
  }

  cancelAll(instanceId) {
    for (const task of this.tasks.values()) {
      if ((!instanceId || task.instanceId === instanceId) && task.status === 'running') {
        task.abort.abort();
        task.status = 'cancelled';
        task.finishedAt = new Date().toISOString();
      }
    }
  }

  trimHistory() {
    if (this.tasks.size <= MAX_HISTORY) return;
    const finished = [...this.tasks.values()]
      .filter((t) => t.status !== 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (this.tasks.size > MAX_HISTORY && finished.length) {
      const oldest = finished.shift();
      this.tasks.delete(oldest.id);
    }
  }
}
