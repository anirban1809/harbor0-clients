import { parentPort, workerData } from 'node:worker_threads';
import { tidyJournalFile, type TidyProgress, type TidyResult } from './journal-tidy';

// Runs tidyJournalFile on each journal off the main thread, saying what it is doing as it goes;
// see tidyJournals.
const files = (workerData as { files: string[] }).files;
const results: TidyResult[] = [];
for (const [index, file] of files.entries()) {
  try {
    results.push(
      tidyJournalFile(file, {
        onStage: (stage) =>
          parentPort?.postMessage({
            stage,
            journal: index + 1,
            journals: files.length,
          } satisfies TidyProgress),
      }),
    );
  } catch (error) {
    results.push({
      file,
      removedChanges: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      error: (error as Error).message,
    });
  }
}
parentPort?.postMessage(results);
