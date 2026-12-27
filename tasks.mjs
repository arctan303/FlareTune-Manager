import { randomUUID } from 'node:crypto';

const MAX_HISTORY = 30;
const MAX_LOGS = 300;
const SERIALIZED_LOGS = 150;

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

  findRunningByLock(instanceId, lockKey) {
    if (!lockKey) return null;
    for (const task of this.tasks.values()) {
      if (task.status === 'running' && task.instanceId === instanceId && task.lockKey === lockKey) {
        return task;
      }
    }
    return null;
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
      lockKey: task.lockKey || null,
      title: task.title,
      status: task.status,
      done: task.done,
      total: task.total,
      succeeded: task.succeeded,
      failed: task.failed,
      skipped: task.skipped,
      currentItem: task.currentItem || '',
      error: task.error,
      result: task.result,
      logs: task.logs.slice(-SERIALIZED_LOGS),
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
    };
  }

  start({ instanceId, kind, title, total = 0, lockKey = null }, runner) {
    if (lockKey) {
      const conflict = this.findRunningByLock(instanceId, lockKey);
      if (conflict) {
        const err = new Error(`同类任务「${conflict.title}」正在运行，请等待完成或先取消后再试。`);
        err.status = 409;
        err.code = 'TASK_CONFLICT';
        throw err;
      }
    }
    const id = randomUUID();
    const abort = new AbortController();
    const task = {
      id,
      instanceId,
      kind,
      lockKey: lockKey || null,
      title,
      status: 'running',
      done: 0,
      total,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      currentItem: '',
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
      current: (label) => {
        task.currentItem = String(label || '').slice(0, 120);
      },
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
          task.currentItem = '';
          task.result = result ?? null;
          task.finishedAt = new Date().toISOString();
        }
      })
      .catch((error) => {
        task.status = abort.signal.aborted ? 'cancelled' : 'failed';
        task.currentItem = '';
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
      task.currentItem = '';
      task.finishedAt = new Date().toISOString();
    }
    return true;
  }

  remove(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.status === 'running') {
      const err = new Error('运行中的任务无法直接删除，请先取消。');
      err.status = 409;
      err.code = 'TASK_RUNNING';
      throw err;
    }
    return this.tasks.delete(taskId);
  }

  clearFinished(instanceId) {
    let removed = 0;
    for (const [id, task] of [...this.tasks.entries()]) {
      if ((!instanceId || task.instanceId === instanceId) && task.status !== 'running') {
        this.tasks.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  cancelAll(instanceId) {
    for (const task of this.tasks.values()) {
      if ((!instanceId || task.instanceId === instanceId) && task.status === 'running') {
        task.abort.abort();
        task.status = 'cancelled';
        task.currentItem = '';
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
