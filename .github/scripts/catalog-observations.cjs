const day = 86400000;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const baseUsdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
function quality(row, now) {
  const quality = row?.quality ?? {};
  const calls = count(quality.l30DaysTotalCalls), payers = count(quality.l30DaysUniquePayers);
  const last = quality.lastCalledAt == null ? null : Date.parse(quality.lastCalledAt);
  if ((last !== null && (!Number.isFinite(last) || last > now || ((calls > 0 || payers > 0) && now-last >= 30*day))) ||
      (calls !== null && payers !== null && payers>calls)) return {calls:null,payers:null};
  return {calls,payers};
}
function key(row) {
  try {
    const url=new URL(row?.resource);
    if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.hash) return null;
    return [url.href,String(row.extensions?.bazaar?.info?.input?.method ?? row.accepts?.find(a=>a?.outputSchema?.input?.method)?.outputSchema.input.method ?? "").toUpperCase()].join("\n");
  } catch {return null;}
}
async function catalog(read, limit=200000, batch=1000) {
  let offset=0,total=null,duplicates=0,conflicts=0,invalid=0;
  const map=new Map();
  while(offset<limit) {
    const page=await read(offset,Math.min(batch,limit-offset));
    if (!Array.isArray(page?.items) || count(page.pagination?.total)===null) throw Error("catalog_coverage_unknown");
    if (total!==null && total!==page.pagination.total) throw Error("catalog_total_changed");
    total=page.pagination.total;
    if (page.pagination.offset!=null && page.pagination.offset!==offset) throw Error("catalog_offset_mismatch");
    if (page.items.length>Math.min(batch,limit-offset) || offset+page.items.length>total) throw Error("catalog_page_overrun");
    for (const item of page.items) {
      const id=key(item);
      if (!id) {invalid++;continue;}
      if(map.has(id)) {
        duplicates++;
        const first=map.get(id);
        if (!first.conflict && JSON.stringify([first.quality,first.accepts])!==JSON.stringify([item.quality,item.accepts])) {
          conflicts++; map.set(id,{resource:first.resource,conflict:true,quality:null,accepts:[]});
        }
      } else map.set(id,item);
    }
    offset+=page.items.length;
    if(offset===total)return {coverage:{positions:offset,reportedTotal:total,uniqueRoutes:map.size,duplicates,conflicts,invalid,complete:true},items:[...map.values()]};
    if(!page.items.length)throw Error("catalog_empty_before_total");
  }
  throw Error("catalog_cap_before_total");
}
async function fetchCatalog() {
  return catalog(async(offset,limit)=>{
    const r=await fetch(`https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources?limit=${limit}&offset=${offset}`,{signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Error("catalog_http_"+r.status);return r.json();
  });
}
function aggregate(rows,now=Date.now()) {
  const q=rows.map(x=>quality(x,now)), calls=q.map(x=>x.calls).filter(x=>x!==null),payers=q.map(x=>x.payers).filter(x=>x!==null);
  return {routes:rows.length,callsObserved:calls.length,payersObserved:payers.length,
    partialCalls:calls.length?calls.reduce((s,n)=>s+n,0):null,
    payerBounds:payers.length===rows.length && payers.length ? [payers.reduce((a,b)=>Math.max(a,b),0),payers.reduce((a,b)=>a+b,0)] : null};
}
function market(data, now=Date.now()) {
  let amount=0n, priced=0, unknownCalls=0, excludedQuote=0, reportedCalls=0, withPositiveCalls=0;
  for(const item of data.items) {
    const {calls}=quality(item,now); if(calls===null){unknownCalls++;continue;}
    reportedCalls+=calls;if(calls>0)withPositiveCalls++;
    const offers=item.accepts;
    if(!Array.isArray(offers)||!offers.length){excludedQuote++;continue;}
    const atoms=offers.map(a=>{
      const n=a?.amount??a?.maxAmountRequired;
      return a?.scheme==="exact" && ["base","eip155:8453"].includes(a.network) && typeof a.asset==="string" &&
        a.asset.toLowerCase()===baseUsdc && typeof n==="string" && /^\d{1,78}$/.test(n) ? BigInt(n):null;
    });
    if(atoms.some(n=>n===null||n!==atoms[0])){excludedQuote++;continue;}
    priced++;amount+=BigInt(calls)*atoms[0];
  }
  return {version:2,date:new Date(now).toISOString().slice(0,10),observedAt:new Date(now).toISOString(),
    model:"current exact Base USDC quote multiplied by CDP-reported 30-day call count; historical prices and settled revenue unknown",
    coverage:data.coverage,pricedRoutes:priced,unpricedRoutes:excludedQuote,unknownCallRoutes:unknownCalls,
    callsOnCoveredRoutes:unknownCalls===data.items.length?null:reportedCalls,withPositiveCalls,estimatedQuotedVolumeAtomicUSDC:priced?String(amount):null,decimals:6};
}
module.exports={catalog,fetchCatalog,aggregate,market,quality};
