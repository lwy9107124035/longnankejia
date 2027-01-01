import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

export function cleanupSessionIds(prefix,activeIds,ledgers) {
  assert.match(prefix,/^load-fixture-[a-f0-9]{24}$/);
  const ids=[...activeIds];
  for(const ledger of ledgers) {
    assert.equal(ledger.prefix,prefix,'Cleanup ledger does not match the selected fixture');
    ids.push(...(Array.isArray(ledger.sessionHashes)?ledger.sessionHashes:ledger.sessionHash?[ledger.sessionHash]:[]));
  }
  assert.ok(ids.length<=1000&&ids.every(id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)),'Invalid recorded cleanup session IDs');
  return [...new Set(ids)];
}

export async function retainedRowsFingerprint(db,keys) {
  assert.ok(Array.isArray(keys)&&keys.length>0&&keys.length<=1000&&new Set(keys).size===keys.length
    &&keys.every(key=>typeof key==='string'&&key.length>0&&!key.includes('load-fixture-')), 'Invalid retained-row key set');
  const rows=await db.prepare("SELECT key,value,revision FROM admin_content_items WHERE generation=(SELECT json_extract(value,'$.generation') FROM admin_state WHERE key='content') AND key IN (SELECT value FROM json_each(?)) ORDER BY key")
    .bind(JSON.stringify(keys)).all();
  assert.equal(rows.results.length,keys.length,'A retained row is missing');
  return {count:rows.results.length,sha256:createHash('sha256').update(JSON.stringify(rows.results)).digest('hex')};
}

// Category counters are a breakdown of kepuCustom, not additional item kinds.
// Compute the expected breakdown from the stored values, independently of write deltas.
export const categoryAccountingSql = `SELECT 'kepuCustom/category/' || CASE
  WHEN json_extract(value,'$.category') IN ('national','provincial','municipal','county','arch','folk')
  THEN json_extract(value,'$.category') ELSE 'other' END AS kind, COUNT(*) AS count
  FROM admin_content_items WHERE generation=(SELECT json_extract(value,'$.generation') FROM admin_state WHERE key='content')
    AND kind='kepuCustom' AND value!='null' GROUP BY 1`;

export async function verifyRecordAccounting(db) {
  const result=await db.batch([
    db.prepare("SELECT value FROM admin_state WHERE key='content'"),
    db.prepare("SELECT kind,SUM(CASE WHEN value!='null' THEN 1 ELSE 0 END) AS count,SUM(length(CAST(value AS BLOB))) AS bytes FROM admin_content_items WHERE generation=(SELECT json_extract(value,'$.generation') FROM admin_state WHERE key='content') GROUP BY kind"),
    db.prepare(categoryAccountingSql)
  ]);
  const marker=JSON.parse(result[0].results[0].value),actualCounts=Object.fromEntries([...result[1].results,...result[2].results].map(row=>[row.kind,row.count]));
  assert.equal(Object.hasOwn(marker,'_writeClaim'),false,'A transient write claim remains');
  for(const [kind,count] of Object.entries(marker.counts))if(!kind.includes('/media/'))assert.equal(count,actualCounts[kind]||0,'Record counts disagree');
  if (Object.keys(marker.counts).some(key => key.startsWith('kepuCustom/category/'))) {
    for (const {kind,count} of result[2].results) assert.equal(marker.counts[kind],count,'Category counts disagree');
  }
  const bytes=result[1].results.reduce((total,row)=>total+row.bytes,0);
  assert.equal(marker.bytes,bytes,'Logical byte accounting disagrees');
  return {countsMatch:true,bytesMatch:true,logicalBytes:bytes,noTransientClaim:true};
}
