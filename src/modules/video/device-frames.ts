import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const outputLimit=64*1024*1024
const dimensions=z.number().int().min(1).max(480)
const format=z.object({width:dimensions,height:dimensions,fps:z.number().positive().max(30),
  max_frames:z.number().int().min(1).max(3000).nullish()})

/** MP4 input only. The decoder never receives a URL or a path supplied by a device. */
export async function deviceFrames(root:string,bytes:Buffer,input:unknown,signal:AbortSignal) {
  signal.throwIfAborted()
  const {width,height,fps,max_frames}=format.parse(input)
  const frameSize=width*height*2
  const limit=Math.min(max_frames??3000,Math.floor(outputLimit/frameSize))
  const manifest=JSON.parse(await readFile(path.join(root,'runtime.json'),'utf8'))
  const executable=path.resolve(root,z.string().min(1).parse(manifest.ffmpeg))
  const relative=path.relative(root,executable)
  if (path.isAbsolute(relative)||relative.startsWith('..')) throw Error('视频运行时路径无效')
  const cwd=await mkdtemp(path.join(tmpdir(),'eden-screen-'))
  try {
    await writeFile(path.join(cwd,'input.mp4'),bytes,{mode:0o600,flag:'wx',signal})
    const {stdout}=await promisify(execFile)(executable,[
      '-nostdin','-v','error','-max_alloc','67108864','-protocol_whitelist','file','-threads','1',
      '-max_pixels','8294400','-f','mov','-enable_drefs','0','-i','input.mp4','-an','-sn','-dn',
      '-filter_threads','1','-vf',`fps=${fps},scale=${width}:${height}`,
      '-frames:v',String(limit),'-pix_fmt','rgb565le','-f','rawvideo','pipe:1',
    ],{cwd,signal,timeout:20000,windowsHide:true,maxBuffer:outputLimit,encoding:'buffer'})
    const total=stdout.length/frameSize
    if (!Number.isInteger(total)||total<1) throw Error('无可用视频帧')
    async function *frames() {
      for (let i=0;i<total;i++) {
        signal.throwIfAborted()
        yield stdout.subarray(i*frameSize,(i+1)*frameSize)
      }
    }
    return {total,frames:frames()}
  } finally { await rm(cwd,{recursive:true,force:true,maxRetries:3}) }
}
