// Device playback is always 32 kHz mono signed PCM16, with no RIFF header.
function chunks(wave:Buffer) {
  const end = wave.readUInt32LE(4)+8
  if (end > wave.length || wave.toString('latin1',0,4)!=='RIFF' || wave.toString('latin1',8,12)!=='WAVE')
    throw Error('无效的 WAV 文件')
  let format:Buffer|undefined, data:Buffer|undefined
  for (let offset=12; offset+8<=end;) {
    const name=wave.toString('latin1',offset,offset+4)
    const length=wave.readUInt32LE(offset+4)
    offset+=8
    if (offset+length>end) throw Error('WAV 数据不完整')
    if (name==='fmt ') format=wave.subarray(offset,offset+length)
    if (name==='data') data=wave.subarray(offset,offset+length)
    offset+=length+(length%2)
  }
  if (!format || format.length<16 || !data?.length) throw Error('缺少音频数据')
  return {format,data}
}

export function devicePcm(wave:Buffer) {
  const {format,data}=chunks(wave)
  const channels=format.readUInt16LE(2), rate=format.readUInt32LE(4)
  if (format.readUInt16LE(0)!==1 || format.readUInt16LE(14)!==16 || ![1,2].includes(channels) ||
    rate<8000 || rate>96000 || format.readUInt16LE(12)!==channels*2) throw Error('设备仅支持单声道或双声道 PCM16')
  const samples=data.length/(channels*2), count=Math.round(samples*32000/rate)
  if (!Number.isInteger(samples) || count<1 || count>8*1024*1024) throw Error('设备音频长度无效')
  if (rate===32000 && channels===1) return data
  const mono=(i:number)=>channels===1 ? data.readInt16LE(i*2) : (data.readInt16LE(i*4)+data.readInt16LE(i*4+2))/2
  const pcm=Buffer.alloc(count*2)
  for (let i=0;i<count;i++) {
    const pos=Math.min(samples-1,i*rate/32000), index=Math.floor(pos), a=mono(index)
    const b=mono(Math.min(samples-1,index+1))
    pcm.writeInt16LE(Math.round(a+(b-a)*(pos-index)),i*2)
  }
  return pcm
}
