// Canonicalize plain public JSON only. Object keys sort by code unit. Arrays
// retain their order because rows, markets and the equity curve are indexed.
import {sha256, stringToHex} from 'viem'
import {requireV3 as check} from '../../src/v3/config'
import {isRecord} from '../../src/agents/protocol'
export function replayHash(payload:unknown) {
 function ordered(v:unknown,depth:number):unknown{
   check(depth<10)
   if(Array.isArray(v))return v.map(item=>ordered(item,depth+1))
   if(isRecord(v))return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k],depth+1)]))
   check(v===null||typeof v==='boolean'||typeof v==='string'||Number.isSafeInteger(v))
   return v
 }
 return sha256(stringToHex(JSON.stringify(ordered(payload,0))))
}
