// A small pool of codec workers with a priority queue (lower number = sooner). Thumbnails for what is on screen jump the queue;
// background thumbnail filling waits behind everything else.
const MAX_WORKERS = Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
const TIMEOUT = { thumb: 90000, decode: 120000, render: 600000 };   // a stuck decoder must not block everything behind it

class Pool {
  constructor() { this.workers = []; this.queue = []; this.seq = 0; this.waiting = new Map(); }

  spawn() {
    const w = new Worker(new URL('../workers/codec.worker.js', import.meta.url), { type: 'module', name: 'codec' });
    w.busy = null;
    w.onmessage = (e) => {
      const { id, ok, res, error } = e.data;
      const job = this.waiting.get(id);
      this.waiting.delete(id);
      clearTimeout(w.timer);
      w.busy = null;
      if (job) ok ? job.resolve(res) : job.reject(new Error(error));
      this.pump();
    };
    w.onerror = (e) => {
      const job = w.busy && this.waiting.get(w.busy);
      if (job) { this.waiting.delete(w.busy); job.reject(new Error(e.message || 'codec worker crashed')); }
      this.workers = this.workers.filter((x) => x !== w);
      w.terminate();
      this.pump();
    };
    this.workers.push(w);
    return w;
  }

  /** run(op, args, prio, key?) -> Promise. A key lets a queued task be re-prioritized or cancelled. */
  run(op, args, prio = 50, key = null) {
    return new Promise((resolve, reject) => {
      if (key) {
        const existing = this.queue.find((t) => t.key === key);
        if (existing) { existing.prio = Math.min(existing.prio, prio); existing.also.push({ resolve, reject }); this.queue.sort((a, b) => a.prio - b.prio); return; }
      }
      this.queue.push({ id: ++this.seq, op, args, prio, key, resolve, reject, also: [] });
      this.queue.sort((a, b) => a.prio - b.prio);
      this.pump();
    });
  }

  cancel(predicate) {
    const keep = [];
    for (const t of this.queue) {
      if (predicate(t)) { const err = new Error('cancelled'); err.cancelled = true; t.reject(err); t.also.forEach((x) => x.reject(err)); }
      else keep.push(t);
    }
    this.queue = keep;
  }

  reprioritize(fn) { for (const t of this.queue) t.prio = fn(t); this.queue.sort((a, b) => a.prio - b.prio); }

  pump() {
    while (this.queue.length) {
      let w = this.workers.find((x) => !x.busy);
      if (!w && this.workers.length < MAX_WORKERS) w = this.spawn();
      if (!w) return;
      const t = this.queue.shift();
      w.busy = t.id;
      const all = [t, ...t.also];
      this.waiting.set(t.id, { resolve: (r) => all.forEach((x) => x.resolve(r)), reject: (e) => all.forEach((x) => x.reject(e)) });
      w.timer = setTimeout(() => {   // give up on this task, replace the worker
        const job = this.waiting.get(t.id);
        this.waiting.delete(t.id);
        this.workers = this.workers.filter((x) => x !== w);
        w.terminate();
        if (job) job.reject(new Error('took too long to process'));
        this.pump();
      }, TIMEOUT[t.op] || 120000);
      w.postMessage({ id: t.id, op: t.op, args: t.args });
    }
  }

  get pending() { return this.queue.length + this.waiting.size; }
}

export const codec = new Pool();
