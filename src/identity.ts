import {generateKeyPairSync,createHash,sign,verify,createPublicKey,randomBytes} from 'node:crypto'

/** An ephemeral identity is part of the listener's displayed name, not a bearer credential.
 * A process that binds the same pipe after shutdown cannot impersonate it. */
function fingerprint(publicDer:Buffer){
  // Node and Desktop's BoringSSL must bind the same Ed25519 key to its name.
  return createHash('sha256').update(publicDer).digest('hex').slice(0,24)
}
function message(alias:string,nonce:string,code:string){
  return Buffer.from(JSON.stringify(['harness-bridge/host-proof/v1',alias,nonce,code]))
}
export function listenerIdentity(prefix:string){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const pub=publicKey.export({type:'spki',format:'der'})
  const alias=prefix.slice(0,23).replace(/-+$/,'')+'-'+fingerprint(pub)
  return {alias,prove(nonce:string,code:string){
    if(!/^[0-9a-f]{48}$/.test(nonce))throw Error('INVALID_CHALLENGE')
    return {key:pub.toString('base64'),proof:sign(null,message(alias,nonce,code),privateKey).toString('base64')}
  }}
}
export function challenge(){return randomBytes(24).toString('hex')}
export function verifyIdentity(alias:string,nonce:string,code:string,raw:unknown){
  if(!raw||typeof raw!=='object'||!code)return false
  const r=raw as {key?:string;proof?:string}
  if(typeof r.key!=='string'||r.key.length>100||typeof r.proof!=='string'||r.proof.length>100)return false
  try{
    const der=Buffer.from(r.key,'base64')
    if(!alias.endsWith('-'+fingerprint(der)))return false
    const key=createPublicKey({key:der,format:'der',type:'spki'})
    return key.asymmetricKeyType==='ed25519'&&verify(null,message(alias,nonce,code),key,Buffer.from(r.proof,'base64'))
  }catch{return false}
}
