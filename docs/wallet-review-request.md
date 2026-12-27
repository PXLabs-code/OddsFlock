# MetaMask 站点复核申请草稿

以下仅为草稿。核对 [MetaMask 官方指引](https://support.metamask.com/stay-safe/safety-in-web3/deceptive-site-ahead-when-trying-to-connect-to-a-site/) 后，可由项目所有者在 [官方仓库](https://github.com/MetaMask/eth-phishing-detect/issues) 申请复核。若调查确认来自第三方检测服务，按对方指引申请复核。禁止附钱包账户、私钥、Cookie、登录签名、未脱敏截图或内部日志。复核期间如钱包发出风险提示，应拒绝连接，不要关闭安全防护。

## Connection warning review for OddsFlock on Base Vibenet

Hi MetaMask security team,

Please review the connection warning for this exact origin only.

https://predictx-sim-26381.bubblymyrtle512.chatgpt.site

OddsFlock is a prediction market test app for developer experiments on Base Vibenet (chain ID 84538453). It does not accept mainnet funds, deposits or real USDC. A user reported that MetaMask showed “悪質 — 危険フラグ付き” when connecting an account from /agents/?publish=1. The message appeared before sign-in. We have advised users to reject flagged requests and keep security protections enabled.

The sign-in flow connects an injected wallet, checks the test network and uses a single, origin-bound EIP-4361 message with a five-minute challenge. It does not request spending approval or a transaction. Publishing a forecast or sending a test transaction is a separate action. There is no seed phrase or private key form.

Can you check the source of the verdict for this hostname, review the site and advise if further remediation is needed? The exact hostname and parent domains did not appear as exact entries in the public eth-phishing-detect config snapshot we checked. We understand that other signals may apply. We are not requesting changes to other hosted sites.

Thank you.
