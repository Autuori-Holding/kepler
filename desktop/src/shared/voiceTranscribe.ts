// Reading voxtype's stdout: it prints progress and log lines around the transcript,
// so the speech is what is left once those shapes are dropped. Pure, shared between
// the main process (which runs the binary) and its test.

const LOG_LINE = /^\d{4}-\d{2}-\d{2}T.*\bINFO\b/;

export function parseVoxtypeOutput(stdout: string): string {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('Loading audio file:') &&
        !line.startsWith('Audio format:') &&
        !line.startsWith('Processing ') &&
        !LOG_LINE.test(line),
    )
    .join(' ')
    .trim();
}
