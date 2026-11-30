# Runtime

- Other modules use only a module's `index.ts` and `tables.ts` (tests may also use its `testing.ts`). Only the owning module writes its tables.
- Never edit `drizzle/` by hand: change the owning `tables.ts` and run `pnpm -C apps/runtime db:generate`.
- The PTY layer (`pty-processes`) is generic: it never imports or branches on harness semantics. Each harness's terminal driver builds its launch envelope.
- A new table that owns a PTY process must declare a foreign key to `pty_processes.id`, or the PTY GC kills its process.
