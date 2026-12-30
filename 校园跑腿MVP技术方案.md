# 校园跑腿 MVP 技术方案（学生 / 基础开发阶段）

> 配套文档：`跑腿小程序调研报告.md`
> 本方案只针对「一名学生或 2–3 人小组、课余时间、零预算、无企业主体、需要演示」的场景。
> 调研报告里的方案 A（SaaS）和 D（商用多端）在这个前提下都不适用，本方案是方案 B 的极简落地版。

---

## 1. 你的真实约束（方案由这 5 条决定，不由技术潮流决定）

| 约束 | 具体表现 | 对方案的影响 |
| --- | --- | --- |
| 没有企业主体 | 个人主体不能开微信支付，跑腿/配送类目基本不批 | 先做**体验版**，不追求发布上线；支付后置或不做 |
| 零预算 | 服务器、域名、备案、地图授权都要钱 | 用**微信云开发**（免服务器、免域名、免运维） |
| 时间碎片 | 每周能投入 6–10 小时，还要上课考试 | 单端、单场景、5 张表、砍掉一切非核心 |
| 要演示/答辩 | 老师看的是跑通闭环、工程规范、思考深度 | 状态机、订单流水、权限校验这些**比功能数量更加分** |
| 单校区单场景 | 用户是同学，骑手也是同学 | 一个端双角色切换，不做商家端、不做多城市、不做 App |

**一句话结论**：做一个**微信小程序原生 + 云开发**的校园跑腿 MVP —— 一个端、两个角色、五张表、一条订单状态机。**不要**自建服务器、不要上微服务、不要买 SaaS、不要先做支付。

---

## 2. 技术选型（含「为什么不选它」）

| 层 | 选择 | 理由 | 不选什么 |
| --- | --- | --- | --- |
| 前端 | **微信小程序原生**（WXML/WXSS/JS，可用 TS） | 单端场景无编译层，报错直接；云开发集成最顺；官方文档最全；校园跑腿教程基本是原生 | 不选 Taro：React 团队才有收益；不选 uni-app：除非你已会 Vue 且需要 H5 演示 |
| 后端 | **微信云开发**（云函数 + 云数据库 + 云存储） | 免服务器/域名/备案/HTTPS；云函数里直接拿 `OPENID`，不用自己写登录态；免费额度够校园用 | 不选自建服务器：备案 1–3 周 + 一年几百块 + 运维时间，全是负收益 |
| 数据库 | 云开发文档型数据库（类 MongoDB） | 无需建表语句，字段可演进，适合快速迭代 | 不选 MySQL：云开发里连自建 MySQL 要额外花钱和配置 |
| 消息 | 订阅消息（一次性） | 下单成功/被接单/已送达三个节点够用 | 不选短信：要钱、要签名审核、要模板报备 |
| 位置 | **地点字典（楼栋/驿站/食堂下拉选择）** | 校园场景地址高度重复，选择比 GPS 更准更快；省掉地图 Key 与授权 | 暂不做地图选点与实时轨迹：精度差、审核敏感、工作量翻倍 |
| 后台 | 云开发控制台 + 一个隐藏的管理员页面 | 数据可直接改，够用 | 不做独立 PC 后台：又多一个项目 |
| 版本管理 | Git（GitHub/Gitee 私有库） | 答辩要看提交记录，也是工程规范的体现 | 不要只在本地改 |

> 如果你的课程明确要求 Vue 或需要 H5 版本：把前端换成 **uni-app**，后端仍然是云开发，其余不变。云开发有 uni-app 的调用方式（`wx.cloud` 在 uni-app 里通过条件编译使用）。

---

## 3. 架构

```
┌──────────────────────────────────────────────┐
│ 微信小程序（一个端）                          │
│  发单人视角：发布 / 我的订单 / 评价            │
│  跑腿员视角：接单大厅 / 我的接单 / 收入        │
│  管理员视角：审核 / 改单 / 统计（openid 白名单）│
└───────────────────┬──────────────────────────┘
                    │ wx.cloud.callFunction
┌───────────────────▼──────────────────────────┐
│ 云函数层（唯一可信边界）                      │
│  login  获取/初始化用户                       │
│  order  create / list / accept / transit /    │
│         cancel / detail                       │
│  user   资料、跑腿员申请、信用分               │
│  pricing 计价规则读取与金额计算                │
│  admin  审核、强制改状态、统计                 │
└───────────────────┬──────────────────────────┘
                    │
┌───────────────────▼──────────────────────────┐
│ 云数据库（5 个集合）    │  云存储（订单凭证图） │
└──────────────────────────────────────────────┘
                    │
        订阅消息 · 微信开放能力
```

**关键原则：小程序端只做展示与交互，所有写操作和跨用户读取都走云函数。** 这是校园项目最容易被忽略、也最容易被老师追问的一点：数据库权限默认是「仅创建者可读写」，如果前端直接查订单列表，别人发的单你根本看不到；把权限改成「所有人可读」，又能被任意改单。正确做法是集合权限全设为「仅创建者可读写」，跨用户访问全部由云函数以管理员身份完成，并在函数里校验归属。

---

## 4. 数据模型（5 个集合，够用且不臃肿）

### users
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `_openid` | string | 云开发自动写入，天然主键 |
| `nickName` / `avatarUrl` | string | 授权获取（用 `chooseAvatar` + `nickname` 输入，别用过时的 getUserProfile） |
| `phone` | string | 手动填写或手机号快速验证（后者需企业主体，学生阶段先手动） |
| `campus` / `building` / `room` | string | 默认取送地址 |
| `role` | string | `user` / `rider`（默认 user） |
| `riderStatus` | string | `none` / `pending` / `approved` / `rejected` |
| `credit` | number | 初始 100，超时/取消扣分 |
| `completedCount` | number | 完成单量，接单排序用 |
| `createdAt` | date | |

### orders（核心）
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `orderNo` | string | 日期 + 6 位随机，便于口头沟通 |
| `type` | string | `express`（取快递）/ `buy`（代买）/ `other` |
| `publisherOpenid` / `publisherName` / `publisherPhone` | | 发单人快照（**不要只存 openid 再去 join**，快照更简单也更稳） |
| `riderOpenid` / `riderName` / `riderPhone` | | 接单后写入 |
| `pickup` | object | `{ place, building, room, contact }`，`place` 取自地点字典（菜鸟驿站/丰巢/食堂…） |
| `delivery` | object | `{ building, room, contact }` |
| `item` | object | `{ desc, weight, images: [fileID] }` |
| `expectTime` | string | 期望送达时间段 |
| `remark` | string | 备注，需内容安全检测 |
| `price` | number | 单位元，两位小数 |
| `feeBreakdown` | object | `{ base, floor, night, weight, total }`，**答辩时讲清楚计价过程很加分** |
| `status` | string | 见第 5 节 |
| `timestamps` | object | `createdAt / acceptedAt / pickedAt / deliveredAt / completedAt / cancelledAt` |
| `cancelReason` / `cancelBy` | string | |

索引（云开发控制台手动建）：`status + createdAt`、`publisherOpenid + createdAt`、`riderOpenid + createdAt`。

### order_logs（状态流水，别省）
`orderId`、`action`（accept/pick/deliver/complete/cancel）、`fromStatus`、`toStatus`、`operatorOpenid`、`operatorRole`、`createdAt`、`extra`。
作用：出问题能追溯；答辩时能展示「每一次状态变更都有审计」；后续做统计也靠它。

### pricing_rules
`key`（如 `campus_default`）、`basePrice`、`perFloor`、`nightSurcharge`、`weightStep`、`updatedAt`。
**金额永远在云函数里算，不要信前端传的 price。** 前端传 `price` 是学生项目最常见的安全漏洞。

### reviews
`orderId`、`fromOpenid`、`toOpenid`、`rating`(1–5)、`tags`（准时/态度好/沟通顺畅）、`content`、`createdAt`。

---

## 5. 订单状态机（严格按这张表实现）

```
待接单 pending ──接单──▶ 已接单 accepted ──取件──▶ 已取件 picked
   │                        │                        │
   │取消(无责)              │取消(需原因)            │送达
   ▼                        ▼                        ▼
已取消 cancelled        已取消 cancelled          已送达 delivered
                                                     │确认/超时自动
                                                     ▼
                                                  已完成 completed
```

规则（写成一张 `ALLOWED` 映射表，云函数统一校验，不要散落在各个页面里）：

| 当前状态 | 允许的下一状态 | 谁能操作 |
| --- | --- | --- |
| pending | accepted, cancelled | 跑腿员接单；发单人取消 |
| accepted | picked, cancelled | 接单人取件；双方取消（记录原因） |
| picked | delivered, cancelled | 接单人送达；异常取消需管理员 |
| delivered | completed | 发单人确认，或 24h 后定时任务自动完成 |
| completed / cancelled | — | 终态，不可变更 |

```js
// utils/constants.js —— 前后端共用同一份常量（云函数里复制一份）
const STATUS = { PENDING:'pending', ACCEPTED:'accepted', PICKED:'picked',
                 DELIVERED:'delivered', COMPLETED:'completed', CANCELLED:'cancelled' };
const ALLOWED = {
  pending:   ['accepted','cancelled'],
  accepted:  ['picked','cancelled'],
  picked:    ['delivered','cancelled'],
  delivered: ['completed'],
  completed: [],
  cancelled: []
};
```

---

## 6. 三个最容易翻车的技术点

### 6.1 并发接单（两个人同时点「接单」）
不要先查再改，用**带条件的原子更新**：把 `status` 一起写进 `where`。

```js
// cloudfunctions/order/index.js（片段）
const res = await db.collection('orders').where({
  _id: orderId,
  status: 'pending'
}).update({
  data: {
    status: 'accepted',
    riderOpenid: OPENID,
    riderName: user.nickName,
    'timestamps.acceptedAt': db.serverDate()
  }
});
if (res.stats.updated === 0) {
  return { code: 409, msg: '手慢了，这单已被接走' };
}
```

这一步同时解决了「重复接单」和「越权改单」两个问题，比 `transaction` 简单，也比加锁可靠。**面试/答辩被问到并发，这就是标准答案。**

### 6.2 数据库权限
- 所有集合：自定义安全规则 → `{"read": "doc._openid == auth.openid", "write": false}`，写操作一律走云函数。
- 需要公开读的（如地点字典、计价规则）单独放一个集合，设 `{"read": true, "write": false}`。
- 管理员判断用 `openid` 白名单（写在云函数环境变量或一个 `admins` 集合），**不要在前端判断**。

### 6.3 订阅消息
- 一次性订阅：每次关键动作前调用 `wx.requestSubscribeMessage({ tmplIds: [...] })`，用户同意后才能发一条。
- 三个模板：新订单提醒（给跑腿员）、接单成功（给发单人）、已送达（给发单人）。
- 体验版也能调，但模板要先去小程序后台「订阅消息」里选用；个人主体可选模板较少，选不到就先用「订单状态变更」这类通用模板，或先不做消息，用页面轮询兜底。

---

## 7. 计价：校园场景别用 GPS

校园里「A 栋到 B 栋」的距离是固定的，用**楼栋映射表**比 GPS 更准、更快、更省事：

```js
// 云函数内：基础价 + 楼层 + 时段 + 重量
function calcPrice({ fromBuilding, toBuilding, floor, weight, hour }) {
  const base = 2.5;
  const cross = fromBuilding !== toBuilding ? 1.0 : 0;
  const floorFee = Math.max(0, floor - 1) * 0.3;
  const night = (hour >= 21 || hour < 7) ? 1.5 : 0;
  const weightFee = Math.max(0, Math.ceil((weight - 2) / 1)) * 0.5;
  const total = base + cross + floorFee + night + weightFee;
  return { base, cross, floorFee, night, weightFee, total: Math.round(total * 100) / 100 };
}
```

把 `feeBreakdown` 存进订单，前端展示「起步价 2.5 + 跨楼 1.0 + 楼层 0.9 = 4.4 元」。**用户不信任不透明的价格，答辩老师也会问这个。**

---

## 8. 支付：分三步走，别一上来就做

| 阶段 | 做法 | 合规性 | 什么时候用 |
| --- | --- | --- | --- |
| **0（推荐先做）** | 平台**不经手钱**：订单只展示金额，送达后用户当面/微信转账给跑腿员 | 最干净，不构成二清，不需要商户号 | 课程项目、内测、答辩演示 |
| 1 | 平台记账（余额/流水），仍线下结算 | 只要不代收代付就还好 | 想演示「钱包/收入统计」时 |
| 2 | 个体户 + 微信支付商户号，在线支付 | 合规，但要做退款、对账、分账 | 真要在校园里长期跑 |

**明确不要做**：用个人收款码收用户的钱，再转给跑腿员。这是典型的二清（平台归集资金），校园小规模没人管，但一旦写进商业计划书或规模化就是硬伤，答辩时也可能被问住。**「平台只撮合、资金不过手」是最适合学生项目的设计**，而且能省掉一整个支付模块的工作量。

---

## 9. 上线路径：先体验版，别死磕发布

| 阶段 | 做法 | 成本 | 用途 |
| --- | --- | --- | --- |
| 开发 | 微信开发者工具 + 云开发环境 | 0 | 本地调试 |
| **体验版** | 上传代码 → 设为体验版 → 添加体验成员 | **0** | **答辩、内测、10 来人试用，完全够** |
| 正式发布 | 个体户执照（线上办，1–3 天，工本费 0）→ 企业主体认证 300 元/年 → 选类目 → ICP 备案 | 几百元 + 1–3 周 | 真要在全校推广 |

- 个人主体能注册小程序、能用云开发、能出体验版，**但开不了微信支付，跑腿/配送类目基本不批**。
- 体验成员有人数上限（十几人量级），做小范围内测足够；要给全班用，就走正式发布。
- 如果学校有创新创业项目、社团或实验室主体，**挂靠是最省事的路径**（需指导老师授权，主体归属要写清楚）。

---

## 10. 目录结构（可以直接照这个建）

```
campus-errand/
├── miniprogram/
│   ├── app.js / app.json / app.wxss
│   ├── pages/
│   │   ├── index/            首页：服务入口 + 进行中订单
│   │   ├── publish/          发布订单（表单 + 图片）
│   │   ├── hall/             接单大厅（跑腿员视角）
│   │   ├── orders/           我的订单（发单/接单 tab）
│   │   ├── order-detail/     详情 + 状态操作按钮
│   │   └── mine/             我的、跑腿员申请、收入
│   ├── components/
│   │   ├── order-card/       订单卡片（多处复用）
│   │   └── status-tag/       状态标签
│   ├── utils/
│   │   ├── cloud.js          统一 callFunction 封装（统一 loading/错误提示）
│   │   ├── constants.js      状态枚举、类型枚举、ALLOWED 映射
│   │   └── format.js         金额、时间格式化
│   └── images/
├── cloudfunctions/
│   ├── login/
│   ├── order/                create/list/detail/accept/pick/deliver/complete/cancel
│   ├── user/                 profile/applyRider/review
│   ├── pricing/              getRules/calc
│   └── admin/                audit/forceStatus/stats
├── project.config.json
└── README.md                 ★ 写清架构、状态机、接口、分工，答辩直接讲这个
```

**`README.md` 别省**。把架构图、状态机表、接口清单、遇到的问题和解决方案写进去，这是「工程素养」最直接的证据，比多做两个页面有用。

---

## 11. 8 周开发计划（按每周 6–10 小时）

| 周 | 目标 | 产出 | 验收标准 |
| --- | --- | --- | --- |
| W1 | 环境与骨架 | 云开发环境、5 个集合、登录云函数、首页静态 | 能拿到 openid 并写入 users |
| W2 | 发布订单 | 发布页、图片上传、地点字典、计价云函数 | 能发一单并在数据库看到完整记录 |
| W3 | 接单闭环 | 接单大厅、并发接单、状态流转、我的订单 | 两个账号能跑通「发单→接单→取件→送达」 |
| W4 | 可演示版 v0.1 | 订阅消息、订单详情、状态流水、README 初稿 | 演示 3 分钟不卡壳，**这就是最小可交付** |
| W5 | 体验完善 | 评价、信用分、取消规则、异常提示 | 取消/超时/重复接单都有正确提示 |
| W6 | 管理能力 | 管理员页：审核跑腿员、强制改状态、简单统计 | 能处理「两人扯皮」的纠纷单 |
| W7 | 内测 | 体验版发布、10 人试用、收集问题 | 至少 20 单真实跑通，记录问题清单 |
| W8 | 收尾 | 文档、演示脚本、答辩 PPT、代码整理 | 别人照着 README 能跑起来 |

前置依赖提醒：**W1 就要去小程序后台把订阅消息模板选好**，模板审核有等待时间，别等到 W4 才发现选不到。

---

## 12. 想加分可以加的（按性价比排序）

1. **状态流水 + 审计**（成本极低）：每次变更留痕，能画出一张订单生命周期图。
2. **计价透明化**：把 `feeBreakdown` 展示成明细，再做一个「同楼 vs 跨楼」价格对比。
3. **信用分与接单上限**：取消扣分、低分限单，讲清规则即可，不用做复杂算法。
4. **简单的数据看板**：今日单量、平均接单时长、取消率、超时率四个指标，用云函数聚合 + 前端画柱状图。
5. **跑腿员热力图/楼栋排行**：说明「哪些楼需求最集中」，有运营视角。
6. **地图轨迹**：最后再做，收益低、审核敏感、工作量大。

---

## 13. 常见坑清单（提前避开能省两周）

| 坑 | 现象 | 解法 |
| --- | --- | --- |
| 数据库权限配错 | 接单大厅一条数据都没有 | 跨用户读取全部走云函数 |
| 前端传价格 | 有人改包把 4.4 元改成 0.01 | 金额只在云函数算 |
| 重复接单 | 两个人显示都接到了 | `where` 带 `status: 'pending'` 条件更新 |
| `setData` 传大对象 | 列表卡顿、白屏 | 只 setData 变化的字段，图片用云存储 URL |
| 订阅消息收不到 | 调用成功但无消息 | 一次性订阅需每次授权；检查模板 ID 与环境 |
| 云函数超时 | 首次调用 3 秒默认超时 | 控制台调大到 10–20 秒，冷启动正常现象 |
| 时区/日期 | 显示差 8 小时 | 统一存 `db.serverDate()`，前端格式化 |
| 图片临时路径 | 换设备图片 404 | 必须 `wx.cloud.uploadFile` 转 fileID |
| 只做前端不做校验 | 换个 openid 就能改别人订单 | 云函数里每个写操作都校验归属 |

---

## 14. 这个方案明确不做什么

- 不做骑手 App（校园里小程序够用，且骑手就是同学）
- 不做商家端、不做多校区、不做加盟
- 不做实时轨迹地图（用「已取件/预计 20 分钟」替代）
- 不做智能派单（先抢单，人少时人工在群里喊）
- 不做在线支付（第一阶段）
- 不自建服务器、不买域名、不备案（发布阶段再说）
- 不买 SaaS（要企业主体、要年费，且学不到东西）

---

*本文档为技术方案，尚未初始化项目。确认后可按第 10 节目录结构生成脚手架与云函数骨架。*
