# PredictX 测试网实验

网页预设市场使用 Tempo Moderato 测试网。另有两个 Sepolia 网络的只读模拟，以及一份 Base Vibenet 独立开发网写入记录。所有金额都按 100 分等于 1 PX 计算，PX 不能转出或兑换。没有主网流程。

## 复核构建与参数检查

在仓库根目录使用 Node.js 22.13 或更高版本。安装锁定依赖后可离线核对编译产物及脚本保护。

```sh
npm ci --ignore-scripts
node scripts/contract-build.mjs --check
node --import tsx tests/testnet-guards.test.ts
```

验证于 2026-12-26 UTC。合约为 [PredictXTestnet.sol](../contracts/PredictXTestnet.sol)，编译器为 solc 0.8.34，运行时代码 8,958 字节，Keccak-256 为 `0xab1f2e48216f7a014c0c026a49abaa002571ce22f3ae2ff0734e0c6ee322f852`。若合约修改过，先核对脚本生成的哈希，再生成新报告。

## 网页预设市场 · Tempo Moderato

2026-12-26 UTC 在 Tempo Moderato 测试网（链 ID `42431`）实际部署合约并创建三个公开轮次。网页使用[发布配置](../src/web3/deployment.ts)中的[合约地址](https://tempo.com/explorer/address/0x2550E6Ef7f2EFE409Aa05BBCfb2E8afD5Fb07D59/?chain=testnet) `0x2550E6Ef7f2EFE409Aa05BBCfb2E8afD5Fb07D59`。请核对浏览器的网络为 Testnet。

以下是[只读验收脚本](../scripts/testnet-verify-tempo.ts)的复核命令。它不使用钱包，也不申请测试币或发起交易。需使用代理时，可在 Node.js 24 下给 `node` 加上 `--use-env-proxy --use-system-ca`。

```sh
node --import tsx scripts/testnet-verify-tempo.ts
```

| 动作 | 时间 UTC | 区块 | Gas | 交易哈希 |
| --- | --- | ---: | ---: | --- |
| 部署 | 20:36:22 | 50930228 | 10,130,691 | [`0x08347f1e7bc241cf1c2a73fd93093cf3792ff5e9adddf2147a1746ed18d3ba68`](https://tempo.com/explorer/tx/0x08347f1e7bc241cf1c2a73fd93093cf3792ff5e9adddf2147a1746ed18d3ba68/?chain=testnet) |
| 成交额轮次 | 20:36:24 | 50930232 | 1,794,255 | `0xe650bb293f5ca5b990ae6a914fd02fea50814457a0b68060b5f9465c98520b2a` |
| 买方地址数轮次 | 20:36:26 | 50930235 | 1,547,007 | `0x6038caac399e915c5376a360a8b41ed48bec8a7d2e4c6a97f886804b3c4a4f67` |
| YES 持仓轮次 | 20:36:28 | 50930239 | 1,547,009 | `0x7b1498c9d78ce4fa7b76665e6b11d11e92ba5aa60bbdd5e1a4e0149bb7da8352` |

在区块 50931208 验证时，四笔交易的哈希、输入、区块归属和成功收据均匹配，原生币 `value` 均为 0。部署区块哈希为 `0xde963a76384dfba8754708d7d1cdf2f1b8ec0fbdbe609cf3ea44e3d12e9b7cc9`。构造字节码及运行时代码哈希匹配，`owner()` 为部署地址 `0x4625d858605Ee293146a74893c8656af1FDe9564`。脚本同时检查了 `MarketCreated`、`RoundOpened` 事件、创建时的 50% 概率和每个市场的固定规则。

| 首批市场 ID | YES 所需条件 | 截止时间 UTC |
| --- | --- | --- |
| 1 | 总成交额达到 1,000 PX | 2026-12-27 20:36:24 |
| 2 | 至少 5 个不同地址买入 | 2026-12-29 20:36:26 |
| 3 | 市场中 YES 净持仓至少 500 份 | 2027-01-02 20:36:28 |

本次复核时三个市场均在交易期。轮次到期需要有人提交 `settleRound` 触发结果计算，之后才可领取，任何地址都可以发起结算或新开同类轮次。部署使用的一次性地址无需保留，页面只使用按规则结算的公开轮。验收脚本使用原始回执中记录的市场 ID，后续换轮不会覆盖首批市场的验证目标。网络可能重置，交易状态及期限应以当前链上查询为准。

## 通过网页完成一轮公开测试网交易

2026-12-26 UTC 在[已发布的 Web3 页面](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/)操作独立自定义市场。Playwright 驱动 Chromium，注入只接受预定动作的 EIP-6963 测试钱包。一次性 EOA 的私钥只存在测试进程内。整个实验在 Tempo Moderato 真实出块，未向默认三个市场提交任何订单。该验证覆盖网站和标准钱包接口，尚未在实体手机的特定钱包应用中验证。

- [自定义实例](https://tempo.com/explorer/address/0x531f04EFe2A44971C73B41875CBc456d4C9Cb1e4/?chain=testnet) 为 `0x531f04EFe2A44971C73B41875CBc456d4C9Cb1e4`，与网站默认合约不同。
- [实验账户](https://tempo.com/explorer/address/0xca62953886C416821Bc1295eA3af96C428180F5a/?chain=testnet) 为 `0xca62953886C416821Bc1295eA3af96C428180F5a`，同时是实例部署者与交易者。实验问题为截止时部署者是否正好持有 65 份 YES，判定由部署者提交。结果用于对账，不是投资收益样本。
- 完整哈希及结构化数据见[回执 JSON](receipts.json)，可直接打开[免登录核验页](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/)。表中第 1 行到第 7 行仅包含应用产生的写交易。SIWE 登录为消息签名，手续费由独立测试水龙头提供，不计入 PX。

| 操作 | 时间 UTC | 区块 | Gas | 变动 PX | 余额 PX | 交易 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 部署独立合约 | 21:13:46 | 50934406 | 10,130,691 | 0.00 | 0.00 | [`0xcf5a47c2…c7baf1`](https://tempo.com/explorer/tx/0xcf5a47c242c3976654bd68bc1dab6fe417851898419168be25dd2f39d5c7baf1/?chain=testnet) |
| 领取 10,000 PX | 21:13:50 | 50934413 | 530,068 | +10000.00 | 10000.00 | [`0x62013106…91b1ce`](https://tempo.com/explorer/tx/0x62013106bed352328f38e731dc1795f0efe3b41695aa63781615fb616691b1ce/?chain=testnet) |
| 创建 62% 市场 | 21:13:53 | 50934418 | 3,313,269 | 0.00 | 10000.00 | [`0xb21447cb…bc7c7d`](https://tempo.com/explorer/tx/0xb21447cbdca704701e444367eeb35e20907aec2bdd56143829798aead3bc7c7d/?chain=testnet) |
| 买入 100 YES | 21:13:57 | 50934427 | 821,228 | -62.12 | 9937.88 | [`0xdded33c5…ab2bbb`](https://tempo.com/explorer/tx/0xdded33c515eabf3934c919c2704db50f721ee123749f8b939f42bb4056ab2bbb/?chain=testnet) |
| 卖出 35 YES | 21:14:01 | 50934434 | 77,596 | +21.76 | 9959.64 | [`0x0c0d89fe…aa9159`](https://tempo.com/explorer/tx/0x0c0d89fef64836ed1c82e2b0e45d457027418130667d0f5c982cf3e007aa9159/?chain=testnet) |
| 截止后判定 YES | 21:17:03 | 50934773 | 286,424 | 0.00 | 9959.64 | [`0x76cff052…0d56fa`](https://tempo.com/explorer/tx/0x76cff0522c75a810da1af562a694414660c76ec9014961f1d7ddac6c200d56fa/?chain=testnet) |
| 兑付剩余 65 YES | 21:17:07 | 50934780 | 542,050 | +65.00 | 10024.64 | [`0x2948e8fc…0553bd`](https://tempo.com/explorer/tx/0x2948e8fc4c4497cbd66d288371ad290bfbcf9b86c4d93591e1633a199b0553bd/?chain=testnet) |

实际成本 62.12 PX，卖出回款 21.76 PX，剩余 65 份命中并兑付 65 PX。原始合约将已领取的份额保留为历史，`claimed=true`，不能再领取。最终余额 10,024.64 PX，净变动 +24.64 PX。7 笔交易附带的原生币金额均为 0。

### 只读复核

```sh
npm run testnet:receipts
PX_URL=https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/ npm run e2e:proof
```

CLI 与页面共用 [proof.ts](../src/web3/proof.ts)。核对网络、部署地址、运行时代码、交易输入、发送地址、回执与区块哈希、事件以及账户和持仓状态，逐笔复算积分。归档时链头为区块 50936754。若节点拒绝历史查询，CLI 会失败。页面会区分暂时无法读取和已确认数据不一致。仅在无法读取时提供带标识的本地存档，不能使用该存档提交订单、认证实时余额或下载已核验报告。浏览器验收需本机 Chromium，默认不执行联网测试。

[浏览器写入脚本](../scripts/testnet-browser.ts)与[部署脚本](../scripts/launch-moderato.ts)均要求显式参数，默认测试不会运行。只有确需新实验时，才在审阅固定来源、网络和动作后使用 `--isolated-moderato` 或 `--deploy-test-rounds`。两者会用一次性地址在公共测试网写入新的公开记录，不会恢复原测试钱包，也不会修改当前站点的地址配置。无需重复运行即可查阅上表。

## 在两个公共测试网执行只读模拟

[模拟脚本](../scripts/testnet-readonly.ts) 只接收下列网络名及可选十进制区块号。省略区块号时取最新块。公共节点可能轮换、限流或清除旧状态，历史区块不再可用时应记录新块号和哈希。

```sh
node --import tsx scripts/testnet-readonly.ts base-sepolia 76977189
node --import tsx scripts/testnet-readonly.ts sepolia 12418693
```

| 网络 | 链 ID | 读取的父区块 | UTC 时间 | 预估创建 gas |
| --- | --- | --- | --- | ---: |
| Base Sepolia | 84532 | [76977189](https://sepolia.basescan.org/block/76977189) | 20:35:06 | 2,031,193 |
| Ethereum Sepolia | 11155111 | [12418693](https://sepolia.etherscan.io/block/12418693) | 20:35:00 | 14,286,103 |

- Base Sepolia 父区块哈希为 `0x6f88a7c1e1642de3fa7696b07d8312970efd7f855c7c4bfbc6cf47152c285119`。
- Ethereum Sepolia 父区块哈希为 `0x0c3920fb5603b7b617edd1999a63045f2c472ab048739a221d6b837514211140`。
- 部署 gas 是节点基于当时区块的估算，可以随链上条件和客户端变化。签名前应重新估算。

脚本先调用 `eth_chainId` 和 `eth_getBlockByNumber`，再用 `eth_estimateGas` 估算开销。无接收方的 `eth_call` 执行创建字节码并核对返回的运行时代码哈希。`eth_simulateV1` 在选定的父区块后构造 5 个临时区块，时间推进均是模拟值。脚本逐一检查返回状态、区块关系、头寸、回执数据和余额。最后用 `eth_getCode` 确认模拟地址上没有持久化的代码。这些操作不需要私钥，不提交交易，也不会生成可供钱包交互的部署地址。[Geth 官方说明](https://geth.ethereum.org/docs/interacting-with-geth/rpc/ns-eth)与 [Base 官方网络说明](https://docs.base.org/get-started/connect-to-base)描述了这些接口与公共节点的限制。

每个网络均执行 36 次模拟调用，35 次成功，另一次重复领取按预期回退为 `AlreadyClaimed`。测试涉及三个独立的虚拟调用者，分别负责创建、普通市场交易和公开轮交易。两网均得到以下结果。

| 验证项 | 观测 |
| --- | --- |
| 交易与报价 | 买 10 份 YES 共支出 5.01 PX，卖 3 份获得 1.50 PX。另一个市场买 6 份 NO 支出 3.01 PX。 |
| 到期与超时 | 剩余 7 份 YES 命中，到账 7.00 PX。另一市场超过结算期限，每份按 0.50 PX 作废结算，共到账 3.00 PX。账户最终为 10,003.48 PX。 |
| 24 小时成交额 | 累计 1,049.88 PX，达到 1,000 PX，结果 YES。 |
| 3 日买方 | 1 个不同买方，未达 5 个，结果 NO。 |
| 7 日持仓 | 买 510 份 YES、卖 10 份，正好达到 500 份，结果 YES。 |
| 公开轮结算 | 另一个地址调用结算。公开轮参与者逐笔领取 2,000、5、500 PX，账户最终为 11,199.47 PX。 |

## Base Vibenet 独立开发网实验

Base 将 Vibenet 定义为实验用网络，随时可能重置。网页不向用户提供这条链，它也不承载网站预设市场。按 [Base 官方 Vibenet 指南](https://docs.base.org/build-on-base/test-on-vibenet)，实验使用指定 RPC 和一次官方测试 gas 请求。开发网重置后，历史交易可能无法再次查询。

[实验脚本](../scripts/testnet-vibenet.ts) 仅允许 Vibenet 链 ID 84538453，固定官方 HTTPS RPC，拒绝重定向。执行前会校验本地编译结果和远端模拟返回的运行时哈希。临时账户在内存里新建，不读取、导出或保存用户钱包和密钥。所有交易的原生币 `value` 均为 0，只有网络手续费消耗无价值的测试 gas。脚本只部署指定字节码，之后只调用新建的这一份合约。水龙头请求与交易广播都不会自动重试。

### 复核开发网记录

在 [Vibenet 浏览器](https://chain.base.org/vibenet/explorer) 输入交易哈希或合约地址。也可执行以下只读命令核实部署收据、运行时代码、所有者、结果、份额和积分，过程不签名、不申请测试 gas。

```sh
node --import tsx scripts/testnet-vibenet.ts --verify 0xbd22fbd660b8dbff7976e8bbe2b86f36252d6749167c6f44712f7d4f8b5d8b71
```

实验合约地址为 `0xC4416199Ee5306A01eB8870612cDD15378CA9a03`，仅用于复核，切勿向其转账。脚本在每笔交易后等到 2 次确认，核对回执状态和目标，再发送下一笔。

| 动作 | 区块 | Gas | 交易哈希 |
| --- | ---: | ---: | --- |
| 部署 | 3571925 | 2,438,461 | `0xbd22fbd660b8dbff7976e8bbe2b86f36252d6749167c6f44712f7d4f8b5d8b71` |
| 创建测试市场 | 3571938 | 278,417 | `0x9aadc296eb127d153cb5b6ad0d941671c4c3c1c032710bec1211068fd6ac46f4` |
| 领取测试积分 | 3571950 | 83,192 | `0x0de25ebbb30268a91058afa040d5c84b70a289300d4af601fee6d8018713a217` |
| 买入 10 份 YES | 3571962 | 154,474 | `0xec8d0823dcd8325a7e895456d7321390351bbe3be3b778cdd9b4b13bd5971c1e` |
| 卖出 3 份 YES | 3571974 | 89,626 | `0xab64bb2f7c74edda8d29addefc74533ebd316e06043e2c96f4f20efac79452b2` |
| 到期公布 YES | 3572396 | 66,996 | `0x4642f8c9685f2de04efc50e47f54df5a05562ac878f49d51fe0afb2ee6f9a2ab` |
| 领取结算积分 | 3572407 | 97,628 | `0xd12f30934cb265d683b4d092ea481ec8167f3c4362dac9c7ee0b170388934c11` |

实验于 2026-12-26 20:40:24 至 20:42:00 UTC 完成。7 笔交易均成功，合计使用 3,208,794 gas。另一个进程从 RPC 重新读取了所有交易和收据，核对了链 ID、发送者、目标地址、交易哈希、顺序、原生币金额为零、调用方法、部署输入、收据状态、区块号和 gas 用量。部署后实际运行时代码与本地编译哈希一致。

市场限定为约 90 秒后公布 YES 的测试事件，未引用外部价格或发生真实金融交易。初始 10,000 PX 减买入 5.01 PX，加卖出 1.50 PX，加结算 7 PX，最终余额为 **10,003.49 PX**。链上查询确认 `claimed = true`，`payout = 700` 分，两次成交后的账户 `nonce = 2`。

### 仅在需要全新实验时使用

下列命令会申请一次开发网测试 gas 并广播 7 笔签名交易，产生新的公开使用记录，通常需要约两分钟。请遵守官方水龙头限制。仅检查此前结果时使用上方的 `--verify` 命令即可。不要将这条写入命令加入自动化测试。若发生网络中断，请检查已提交交易的回执，勿盲目重跑。

```sh
node --import tsx scripts/testnet-vibenet.ts --confirm-vibenet-experiment
```

本记录覆盖指定合约版本、网络和调用序列。合约授权、预言机信任边界、价格偏差以及维护要求见[合约检查记录](contract.md)。这些实验不能替代独立审计。
