import type { RequestContext,Result } from '../external-service/index.ts'
export interface QqBus {
  online:(id:number)=>boolean
  push:(id:number,message:unknown)=>boolean
  drop:(id:number)=>void
  request:(id:number,ack:string,request:string,messages:unknown[],validate?:()=>boolean)=>Promise<Record<string,unknown>>
}
export type QqContext=RequestContext & {base:string;bus:QqBus;after:(task:()=>void)=>void;
  availability?:((raw:unknown)=>Promise<unknown>)|undefined;
  service?:boolean;transaction?:<T>(job:(db:RequestContext['db'])=>T)=>T;commit?:(work:(db:RequestContext['db'],user:number)=>Result)=>Result;
  permission?:((raw:unknown)=>unknown)|undefined;mediaRoot?:string|undefined}
