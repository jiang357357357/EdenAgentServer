import { logDiagnostic } from '../modules/logging/index.ts'

/** Measure consecutive phases without logging account identifiers or paths. */
export function startupTimer(origin: 'mon' | 'local', area: string, start = performance.now()) {
  let last = start
  const stagesMs: Record<string, number> = {}
  return (phase: string, done = false, now = performance.now()) => {
    stagesMs[phase] = Math.round(now - last)
    last = now
    if (done) logDiagnostic({ event: 'server.startup.timing', origin, area, stagesMs, totalMs: Math.round(now - start) })
  }
}
