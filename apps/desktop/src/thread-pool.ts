// Imported before everything else in the main process: the size is read when the first file,
// DNS or crypto call is made, and cannot be changed after that.
//
// Node runs file system calls, DNS look-ups and some crypto on a pool of 4 threads. A drive or
// share that stops answering never returns the calls sent to it, so a handful of them (one
// folder listing looks at 16 files at once) used to take every thread: every other folder, and
// even looking up the server's address, then waited on the dead drive. With a larger pool the
// stuck calls sit on their own threads and the rest of the app carries on. Idle threads cost
// next to nothing. Checked on Windows 11 too: with six looks stuck on a network share that
// never answers, a look at C:\ waited 42 s with 4 threads and took no time with this setting.
process.env.UV_THREADPOOL_SIZE ||= '64';
/** How many threads the pool has. */
export const threadPoolSize = Number(process.env.UV_THREADPOOL_SIZE) || 4;
