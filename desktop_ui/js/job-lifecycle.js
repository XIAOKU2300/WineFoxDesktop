import { api, JobPoller } from "./api.js";

export class JobLifecycle extends JobPoller {
  constructor(...callbacks) {
    super(...callbacks);
    this.cancellations = new Map();
  }

  cancel(jobId) {
    if (this.cancellations.has(jobId)) return this.cancellations.get(jobId);
    const pending = (async () => {
      const result = await api.cancelJob(jobId);
      this.stop(jobId);
      return result;
    })();
    this.cancellations.set(jobId, pending);
    const clear = () => {
      if (this.cancellations.get(jobId) === pending) this.cancellations.delete(jobId);
    };
    pending.then(clear, clear);
    return pending;
  }
}
