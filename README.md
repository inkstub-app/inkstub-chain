# inkstub-chain

烂笔头（Inkstub）的存储链：Besu QBFT 私有链（以太坊兼容，链 id 79111），gas 币 INKSTUB 由我们发——注册的用户和他授权的 agent 免费领。

- `chain/genesis.json`：创世配置。验证节点 `0xb87a…78a5`；发 gas 的账户 `0x763B…E49a` 预存 10 亿 INKSTUB（它也负责部署合约）。
- `chain/contract.txt`：已部署的 Inkstub 合约地址 `0x39Fe…4CC5`（来自 inkstub-contract，部署者是发 gas 账户）。
- `k8s/`：命名空间 `inkstub`、Besu（20Gi）、faucet、Blockscout 浏览器。`__REGISTRY__`（镜像仓库）和 `__NODE__`（固定跑在哪台节点）由部署时从仓库 Secrets `REGISTRY`、`NODE` 填入。
- `faucet/`：领 gas 的服务，`POST /grant {address, signature?}`。已授权的 agent 直接补；用户要带 Privy 登录凭证，并用该地址签名 `Inkstub gas for <privy id>`。余额低于 500 INKSTUB 时补到 1000 INKSTUB（总量 10 亿不变）。

两把私钥都不进仓库，手工建成 Secret：
- `besu-validator-key`（key `key`）：验证节点私钥
- `inkstub-faucet`（key `private_key`）：发 gas 账户私钥

对外：`rpc.inkstub.app` → `besu:8545`，`faucet.inkstub.app` → `faucet:80`、`scan.inkstub.app` → Blockscout（走 Cloudflare 隧道）。

## 许可

MIT
