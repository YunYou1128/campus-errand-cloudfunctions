# 校园跑腿小程序 · 后端云函数（实验五）

《智能软件工程》实验五「校园跑腿小程序（后端）」源码。基于微信云开发（云函数 + 云数据库 + 云存储 + 定时触发器），作为唯一可信边界。

## 云函数清单

| 云函数 | 主要 action | 职责 |
| --- | --- | --- |
| `login` | — | OPENID 身份初始化 |
| `order` | `create / detail / listMine / pay / confirm / cancel / systemCancel` | 订单双状态机（`status` + `fundStatus`）与原子条件更新 |
| `rider` | `apply / info / nearby / accept / pick / deliver / mine` | 跑腿员申请、接单大厅与取送流转 |
| `pricing` | `quote / matchCity / openHere / list` | 云端计价，不信前端传价 |
| `wallet` | `info / logs / devGrant` | 测试币钱包与流水 |
| `geo` | `distance / ip` | 距离与城市识别 |
| `cron` | 触发器 `orderSweep`（每 5 分钟） | 超时订单自动取消与退款 |
| `init` | — | 初始化集合与基础规则 |

`scripts/` 为各云函数的接口测试脚本。

## 配套仓库与文档

- 前端（实验四）：https://github.com/YunYou1128/campus-errand-miniprogram
- `校园跑腿MVP技术方案.md`（数据模型/状态机/接口设计）、`体验版发布清单.md`（部署顺序与触发器验收）

> 部署时选择「上传并部署：云端安装依赖」，并为 `cron` 单独「上传触发器」。
