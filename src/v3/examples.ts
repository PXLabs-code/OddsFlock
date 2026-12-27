import type { Hash } from 'viem'
export const examples: readonly { action: string; hash: Hash }[] = [
  { action: 'faucet', hash: '0x6fd061dd1f8575243265ea041d92276703927f76a1b64441efa5ad2754fae00a' },
  { action: 'buy', hash: '0x4908eab80331dc77dcb1e17f229aceed356e52be4756c520ba7201eb2a01eed3' },
  { action: 'sell', hash: '0x576f83053b4c5173c42786e343b15f5b3513f6445dd515345b436a34119bcc51' },
  { action: 'settle', hash: '0xa9b06772061f7e16a3dbc463686650537281e22101929998dab6a2b7626287da' },
  { action: 'settleShared', hash: '0xba479e1f9569002213b5b8b1c6cf6396104c517efee5f0342f772e2d0c9548e1' },
  { action: 'claim', hash: '0xf0870f8c0f8382703aad4a7b519aa60f330fff17d6638251cf4f154917d34918' },
]
