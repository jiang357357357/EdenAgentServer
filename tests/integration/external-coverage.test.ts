import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync,readFileSync } from 'node:fs'
import { fixture } from './external-fixture.ts'
import { qqRoute } from '../../src/transport/http/external-qq.ts'
import { espRoute } from '../../src/transport/http/external-esp.ts'
import { generalRoute } from '../../src/transport/http/external-general.ts'
import { mobileVoicePath } from '../../src/transport/http/external-mobile.ts'

const audit=new URL('../../../../文档/技术/Core合并审计/会话分工.csv',import.meta.url)
test('B declaration audit covers every HTTP root and preserves non-owned paths and WS routing',
  {skip:!existsSync(audit)},async t=>{
  const lines=readFileSync(audit,'utf8').split(/\r?\n/).filter(v=>v.startsWith('"B","core","HTTP"'))
  const {source}=await fixture(t)
  assert.equal(lines.length,82)
  for (const line of lines) {
    const pattern=line.split('","')[3]!
    const path='/'+pattern.replace(/\(\?P<[^)]+\)/g,'1').replace('<str:method>','list')
      .replace('<int:bot_id>','1').replace(/[$^]/g,'')
    const res=await fetch(source+path,{method:'POST',body:'{}'})
    assert.ok([400,401,403,405].includes(res.status),path+' '+res.status)
    await res.body?.cancel()
  }
  for (const path of ['/api/users/me/','/api/agent/characters/','/api/devices/mobile/directory/','/api/shared-workspace/v1/spaces']) {
    const response=await fetch(source+path,{method:'POST',body:'intact'})
    assert.equal(response.status,418)
    assert.equal(await response.text(),'intact')
  }
  const paths=['/ws/esp32/login/','/ws/esp32/device/AA:BB:CC:DD:EE:FF/','/ws/qq_devices/login/',
    '/ws/qq_devices/bot/123456/',mobileVoicePath,'/ws/alpha/beta/42/','/ws/stt/realtime/']
  for (const path of paths) {
    const handlers=[espRoute.test(path),qqRoute.test(path),path===mobileVoicePath,generalRoute.test(path)]
    assert.equal(handlers.filter(Boolean).length,path.includes('/stt/')?0:1,path)
  }
})
