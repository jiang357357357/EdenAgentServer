export function businessSocket(url?: string) {
  return url?.startsWith('/ws/') || url?.split('?', 1)[0] === '/api/devices/mobile/directory/'
}
