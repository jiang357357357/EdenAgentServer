type Ring = number[][]
type Geometry = { type: 'Polygon'; coordinates: Ring[] } | { type: 'MultiPolygon'; coordinates: Ring[][] }

function inside(ring: Ring, x: number, y: number) {
  let previous = ring.at(-1)!
  let hit = false
  for (const point of ring) {
    const a = point[0]!, b = point[1]!, c = previous[0]!, d = previous[1]!
    if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) hit = !hit
    previous = point
  }
  return hit
}

export function contains(geometry: Geometry, x: number, y: number) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
  return polygons.some(([outer, ...holes]) => !!outer && inside(outer, x, y) && !holes.some(ring => inside(ring, x, y)))
}

// Keep the same transform and coverage bounds as Core LocationService/store.py.
export function gcj02(longitude: number, latitude: number) {
  if (longitude < 72.004 || longitude > 137.8347 || latitude < 0.8293 || latitude > 55.8271)
    return { longitude, latitude }
  const x = longitude - 105, y = latitude - 35
  const { sin, cos, sqrt, abs, PI } = Math
  const wave = (20 * sin(6 * x * PI) + 20 * sin(2 * x * PI)) * 2 / 3
  const dy = -100 + 2*x + 3*y + 0.2*y*y + 0.1*x*y + 0.2*sqrt(abs(x)) + wave
    + (20*sin(y*PI) + 40*sin(y/3*PI))*2/3 + (160*sin(y/12*PI) + 320*sin(y*PI/30))*2/3
  const dx = 300 + x + 2*y + 0.1*x*x + 0.1*x*y + 0.1*sqrt(abs(x)) + wave
    + (20*sin(x*PI) + 40*sin(x/3*PI))*2/3 + (150*sin(x/12*PI) + 300*sin(x/30*PI))*2/3
  const a = 6378245, e = 0.006693421622965943, rad = latitude / 180 * PI
  const magic = 1 - e * sin(rad) ** 2
  return {
    longitude: longitude + dx * 180 / (a / sqrt(magic) * cos(rad) * PI),
    latitude: latitude + dy * 180 / ((a * (1-e)) / (magic * sqrt(magic)) * PI),
  }
}
