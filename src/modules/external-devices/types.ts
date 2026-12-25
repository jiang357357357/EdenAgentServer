export type DeviceBus={
  key:string
  active:(id:number)=>boolean
  send:(id:number,type:string,domain:string,action:string,data:unknown,requestId?:string)=>void
  close:(id:number)=>void
  attempts:Map<number,{count:number;until:number}>
}
