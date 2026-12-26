const usdc="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
async function externalTransfers(read,recipient,self,now=Date.now()) {
  const start=Date.parse(new Date(now).toISOString().slice(0,10)), from=start-86400000;
  const seenPages=new Set(), events=new Map(); let next=null, pages=0;
  for(;pages<100;pages++){
    const page=await read(next);
    if(!Array.isArray(page?.items) || !Object.hasOwn(page,"next_page_params"))throw Error("transfer_page_incomplete");
    for(const t of page.items){
      const at=Date.parse(t.timestamp);
      if(!Number.isFinite(at)) throw Error("transfer_timestamp_missing");
      if(at<from || at>=start) continue;
      const to=t.to?.hash, sender=t.from?.hash, asset=t.token?.address_hash??t.token?.address;
      const address=value=>typeof value==="string" && /^0x[a-f0-9]{40}$/i.test(value);
      if(!address(to))throw Error("transfer_recipient_missing");
      if(to.toLowerCase()!==recipient)continue;
      if(!address(asset) || !address(sender))throw Error("transfer_asset_or_sender_missing");
      if(asset.toLowerCase()!==usdc || self.includes(sender.toLowerCase()))continue;
      if(!/^\d+$/.test(t.total?.value??"")) throw Error("transfer_amount_missing");
      const hash=t.transaction_hash||t.tx_hash, idx=t.log_index;
      if(typeof hash!=="string" || !/^0x[a-f0-9]{64}$/i.test(hash) || !/^\d+$/.test(String(idx)))throw Error("transfer_identity_unknown");
      const id=hash.toLowerCase()+":"+idx, amount=BigInt(t.total.value);
      if(events.has(id)&&events.get(id)!==amount)throw Error("transfer_conflict");
      events.set(id,amount);
    }
    if(page.next_page_params===null){
      const amounts=[...events.values()].filter(value=>value>=2000n);
      return {status:"observed",day:new Date(from).toISOString().slice(0,10),pages:pages+1,
        candidateTransfers:amounts.length,amountAtomicUSDC:String(amounts.reduce((a,b)=>a+b,0n)),sales:null};
    }
    next=page.next_page_params;
    if(!next || typeof next!=="object" || Array.isArray(next) || !Object.keys(next).length) throw Error("transfer_cursor_invalid");
    const token=JSON.stringify(next,Object.keys(next).sort());if(seenPages.has(token))throw Error("transfer_cursor_repeat");
    seenPages.add(token);
  }
  throw Error("transfer_page_limit");
}
module.exports={externalTransfers};
