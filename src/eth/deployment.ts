// Public test deployment. Verify against the release bytecode and all four receipts.
export const vibenet = {
  chain: 84538453,
  address: '0xAc03F526CbDD5AC79E4A51a339A1d365C23a7Dd4',
  block: 3671958n,
  transaction: '0xe935b1815175e08ac282f5fcacf453bdfa5e7512174d9af6f98baf5cebc05a65',
  rounds: [
    '0x95f4a6c5844795b202536a0111d4450b260efd8f625b5a8246228cca13882264',
    '0xcd598b6009fdaba9f275b7ad8ac83fd3a7c80458665b859f76c1872c95a0e59b',
    '0xfc193bdf82a3291a57f1aed60ee094ed6874c14ed75d65bc9bf3647d6c629c71',
  ],
} as const
