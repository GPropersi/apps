// Logging helpers shared by the startup, the shutdown and the request layers. Lines carry error CLASSES only: a driver
// error message can quote a host, a password, an email or a query value.

export type Log = (line: string) => void;

/** One timestamped line on stderr (container logs go to the journal). */
export const consoleLog: Log = (line) => {
  console.error(`${new Date().toISOString()} ${line}`);
};

/** The error's class name, or its typeof; anything that is not a plain identifier collapses to "Error". */
export function errorClass(err: unknown): string {
  const name = err instanceof Error ? err.constructor.name : typeof err;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : "Error";
}
