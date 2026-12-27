# Base Vibenet 部署证据

[核验页面](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/) · [机器可读记录](verification.json) · [合约信息与 ABI](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v1/contract/) · [Base 开发网说明](https://docs.base.org/build-on-base/test-on-vibenet)

2026 年 12 月 27 日使用官方开发网水龙头提供的无现金价值测试 ETH，在 Base Vibenet 部署并开启首轮市场。以下为一次核验快照，最新状态以当前开发网为准。

| 参数 | 值 |
| --- | --- |
| 网络 | Base Vibenet，链 ID 84538453 |
| RPC | `https://rpc.vibes.base.org` |
| 区块浏览器 | <https://chain.base.org/vibenet/explorer> |
| 合约地址 | `0xAc03F526CbDD5AC79E4A51a339A1d365C23a7Dd4` |
| 部署区块 | 3671958 |
| 部署哈希 | `0xe935b1815175e08ac282f5fcacf453bdfa5e7512174d9af6f98baf5cebc05a65` |
| 运行时代码哈希 | `0x256fc150428a5fe4b357658d2efaab28949b70eb0457a54ae8f505943ba1f95b` |

| 首轮市场 | 初始资金 | 截止时间 UTC |
| --- | --- | --- |
| [#1 成交额](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/?hash=0x95f4a6c5844795b202536a0111d4450b260efd8f625b5a8246228cca13882264) | 0.01 测试 ETH | 2026-12-28 02:13:53 |
| [#2 不同买入地址](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/?hash=0xcd598b6009fdaba9f275b7ad8ac83fd3a7c80458665b859f76c1872c95a0e59b) | 0.01 测试 ETH | 2026-12-30 02:13:56 |
| [#3 YES 持仓](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/?hash=0xfc193bdf82a3291a57f1aed60ee094ed6874c14ed75d65bc9bf3647d6c629c71) | 0.01 测试 ETH | 2027-01-03 02:13:58 |

初始流动性提供地址为 `0xfd729F7c81C21Ad7D7CbC6FEEa968Be8dFDc3CA8`。该一次性测试账户不保存密钥，剩余测试 ETH 及这三轮属于它的流动性余款无法取回。其他参与者的可兑付款和新一轮流动性独立。该做法仅适合可重置开发网实验。

## 只读验证

```sh
npm ci
npm run contract:check
npm run testnet:verify
```

只读脚本核对链 ID、创建交易输入、合约派生地址、收据、区块归属、代码哈希、开轮记录以及整体抵押。市场有可用报价时，脚本还能以公开地址检查未签名预演。网络重置或节点裁剪历史后，这些检查可能失败。请保留原始证据，停用失效合约并重新核实网络。系统不会退回旧报价或切换到其他网络。

`npm run testnet:simulate` 在没有发布参数时只做创建预演。常规开发与发布网站均无需重新部署合约。不要将生产私钥写入部署脚本、环境变量或前端。
