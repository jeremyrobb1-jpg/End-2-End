// Work that carries on after a request has been answered: test runs and
// automatic deploys. Tracked so the automated tests can wait for it to finish.
let idle: Promise<void> = Promise.resolve();

export function inBackground(work: Promise<unknown>): void {
  idle = Promise.all([idle, work]).then(
    () => {},
    () => {},
  );
}

export const backgroundSettled = (): Promise<void> => idle;
