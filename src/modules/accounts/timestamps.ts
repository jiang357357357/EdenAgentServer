// Preserve Django's Asia/Shanghai timestamps including microseconds: they form part of the durable admission key.
export function shanghaiTime(raw: unknown) {
  const [second, fraction] = String(raw).split('.')
  const date = new Date(Date.parse(second!.replace(' ','T')+'Z')+8*3600000)
  return date.toISOString().slice(0,19)+(fraction && Number(fraction) ? '.'+fraction.padEnd(6,'0') : '')+'+08:00'
}
