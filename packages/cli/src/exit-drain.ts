const EXIT_FORCE_TIMEOUT_MS = 10_000;

interface DrainableStream {
  write: (chunk: string, callback: () => void) => unknown;
}

interface ExitIo {
  stdout: DrainableStream;
  stderr: DrainableStream;
  exit: (code: number) => void;
  setExitCode: (code: number) => void;
}

/**
 * Ends the process with `code` once stdout and stderr have flushed. A pipe is asynchronous
 * on some platforms, so `process.exit` straight after a large write drops what is still
 * queued. Setting `exitCode` and exiting from the write callbacks keeps every byte.
 */
export function finish(code: number, io: ExitIo): void {
  io.setExitCode(code);
  // A handle a command left open must not hold the process after its output is out.
  setTimeout(() => io.exit(code), EXIT_FORCE_TIMEOUT_MS).unref();
  io.stdout.write('', () => {
    io.stderr.write('', () => io.exit(code));
  });
}
