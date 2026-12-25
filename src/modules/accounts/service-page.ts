function link(url:URL,page:number) {
  const target = new URL(url)
  if (page===1) target.searchParams.delete('page')
  else target.searchParams.set('page',String(page))
  target.searchParams.sort()
  return target.href
}

export function servicePage(url:URL,count:number,read:(limit:number,offset:number)=>unknown[]) {
  const params = url.searchParams
  const size = Number(params.get('page_size'))
  const page_size = Number.isInteger(size) && size>0 ? Math.min(size,100) : 20
  const total_pages = Math.max(1,Math.ceil(count/page_size))
  const page = params.get('page')==='last' ? total_pages : Number(params.get('page') || 1)
  if (!Number.isInteger(page) || page<1 || page>total_pages) return {status:404,data:{detail:'无效页码。'}}
  return {status:200,data:{count,page_size,current_page:page,total_pages,results:read(page_size,(page-1)*page_size),
    next:page<total_pages ? link(url,page+1) : null,previous:page>1 ? link(url,page-1) : null}}
}
