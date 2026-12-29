const writers = new Map<string, Promise<void>>();

export async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const run = (writers.get(file) ?? Promise.resolve()).then(work);
  const settled = run.then(() => {}, () => {});
  writers.set(file, settled);
  try {
    return await run;
  } finally {
    if (writers.get(file) === settled) writers.delete(file);
  }
}
