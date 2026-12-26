/**
 * Runs `job` one at a time. A call made while it is running returns at once. A
 * call that carries news is not dropped: the job runs once more after, so what
 * arrived too late for this run is seen. A `retry` carries none, so the run
 * under way is enough.
 */
export function oneAtATime(job: () => Promise<void>): (retry?: boolean) => Promise<void> {
  let running = false;
  let again = false;
  return async (retry = false) => {
    if (running) return void (again ||= !retry);
    running = true;
    try {
      do {
        again = false;
        await job();
      } while (again);
    } finally {
      running = false;
    }
  };
}
