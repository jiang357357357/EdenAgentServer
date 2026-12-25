import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { deviceVideo } from '../../../src/transport/http/device-video.ts'
import { deviceFrames, defaultVideoRuntimeRoot } from '../../../src/modules/video/index.ts'
import { devicePcm } from '../../../src/modules/voice/index.ts'

const root=defaultVideoRuntimeRoot()
const manifest=path.join(root,'runtime.json')
const params={width:16,height:16,x:0,y:0,fps:5,max_frames:2}
test('screen playback rejects private destinations, arbitrary protocols and credentials',async()=>{
  const decode=deviceVideo(root)
  for (const url of ['https://127.0.0.1/x','https://[::1]/','file:///etc/hosts','http://example.test','https://a:b@example.test/'])
    await assert.rejects(decode(url,params,AbortSignal.timeout(1000)),/公网/)
})
test('bundled decoder outputs bounded little-endian RGB565 frames',{skip:!existsSync(manifest)},async()=>{
  const executable=path.resolve(root,JSON.parse(readFileSync(manifest,'utf8')).ffmpeg)
  const bytes=execFileSync(executable,['-v','error','-f','lavfi','-i','color=red:s=32x32:d=1:r=5',
    '-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'],{windowsHide:true,timeout:10000})
  const {total,frames}=await deviceFrames(root,bytes,params,AbortSignal.timeout(10000))
  assert.equal(total,2)
  let count=0
  for await (const frame of frames) {
    assert.equal(frame.length,16*16*2)
    assert.ok((frame.readUInt16LE(0)>>11)>=30)
    count++
  }
  assert.equal(count,total)
})
test('device audio rejects malformed containers and preserves 32 kHz mono samples',()=>{
  const wave=Buffer.from('524946462800000057415645666d74201000000001000100007d000000fa00000200100064617461040000000000e803','hex')
  assert.deepEqual(devicePcm(wave),wave.subarray(44))
  assert.throws(()=>devicePcm(wave.subarray(0,45)))
  wave.writeUInt16LE(3,20)
  assert.throws(()=>devicePcm(wave))
})
