import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { connect as secure } from 'node:tls'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

type Message={host:string;port:number;security:'ssl'|'starttls'|'plain';username:string;password:string;
  to:string[];content:string;subject:string;html:string}
export type MailDelivery=(m:Message)=>Promise<Record<string,number>>
const b64=(s:string)=>Buffer.from(s).toString('base64')
function mime(m:Message,to:string[]) {
  const boundary='eden-'+randomUUID()
  const content=(type:string,value:string)=>[
    'Content-Type: text/'+type+'; charset=utf-8','Content-Transfer-Encoding: base64','',...(b64(value).match(/.{1,76}/g)??[])
  ]
  const subject=(m.subject.match(/.{1,12}/gu)??[]).map(s=>'=?UTF-8?B?'+b64(s)+'?=').join('\r\n ')
  const plain=content('plain',m.content)
  const body=m.html?['Content-Type: multipart/alternative; boundary="'+boundary+'"','',
    '--'+boundary,...plain,'--'+boundary,...content('html',m.html),'--'+boundary+'--']:plain
  return ['From: '+m.username,'To: '+to.join(',\r\n '),'Subject: '+subject,'Date: '+new Date().toUTCString(),
    'Message-ID: <'+randomUUID()+'@'+m.username.split('@')[1]+'>','MIME-Version: 1.0',...body,'.'].join('\r\n')
}
function dialog(socket:Socket) {
  const lines=createInterface({input:socket,crlfDelay:Infinity})
  const reader=lines[Symbol.asyncIterator]()
  const stop=()=>lines.close()
  socket.on('error',stop)
  async function command(line:string,allowed:number[]) {
    if (line) socket.write(line+'\r\n')
    for (let i=0;i<64;i++) {
      const {value,done}=await reader.next()
      if (done||!/^\d{3}[ -]/.test(value)||value.length>4096) throw new Error('SMTP 响应无效')
      const code=Number(value.slice(0,3))
      if (!allowed.includes(code)) throw new Error('SMTP 拒绝操作')
      if (value[3]===' ') return code
    }
    throw new Error('SMTP 响应过长')
  }
  return {command,close:()=>{socket.off('error',stop);lines.close()}}
}
export const smtp:MailDelivery=async m=>{
  let socket:Socket=connect({host:m.host,port:m.port})
  let reader:ReturnType<typeof dialog>|undefined
  const timer=setTimeout(()=>socket.destroy(),30000)
  try {
    await once(socket,'connect')
    if (m.security!=='ssl') {
      reader=dialog(socket)
      await reader.command('',[220])
      await reader.command('EHLO localhost',[250])
    }
    if (m.security!=='plain') {
      if (reader) {await reader.command('STARTTLS',[220]);reader.close()}
      socket=secure({socket,servername:m.host,rejectUnauthorized:true})
      reader=dialog(socket)
      await once(socket,'secureConnect')
      if (m.security==='ssl') await reader.command('',[220])
      await reader.command('EHLO localhost',[250])
    }
    const {command}=reader!
    await command('AUTH LOGIN',[334])
    await command(b64(m.username),[334])
    await command(b64(m.password),[235])
    await command('MAIL FROM:<'+m.username+'>',[250])
    const rejected:Record<string,number>={}
    for (const to of m.to) {
      const status=await command('RCPT TO:<'+to+'>',[250,251,450,451,452,550,551,552,553,554])
      if (status>=400) rejected[to]=status
    }
    const accepted=m.to.filter(to=>!Object.hasOwn(rejected,to))
    if (accepted.length) {
      await command('DATA',[354])
      await command(mime(m,accepted),[250])
    }
    socket.write('QUIT\r\n')
    return rejected
  } finally {clearTimeout(timer);reader?.close();socket.destroy()}
}
