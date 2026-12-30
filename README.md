# 河粉工厂 · 连锁点单小程序

**0.3.0 三端独立入口 + 采购配送联调版** · 所有门店、价格、流水都是示例。不连接微信支付、不处理真金实银、不对公网开放。门店名为演示占位，不代表实际开店或加盟。全站金额内部采用整数分（`priceFen`），页面统一展示人民币 RMB（「元」后缀，如 `18.00元`）。

## 5 分钟上手

1. 解压源码；安装 **Node.js 20 或以上**。
2. 在有 `package.json` 的目录，按需选择以下任一方式启动（无 NPM 依赖，无需 `npm install`）：
   - **本机演示模式**（显式开启 `DEMO_MODE=1` 仅启用模拟业务；门店/总部/配送登录仍需单独配置凭证，Windows 可在已配置环境中运行 `start-demo.cmd`）：
     ~~~sh
     DEMO_MODE=1 npm start
     ~~~
   - **自定义账号模式**（推荐用于试点或团队联调；未开启 `DEMO_MODE=1` 时，缺配置的登录入口一律拒绝启用，不会静默回退默认密码）：
     ~~~sh
     STORE_LONGXU_USER=longxu-ops STORE_LONGXU_PASS='<龙圩独立密码>' \
     STORE_WANXIU_USER=wanxiu-ops STORE_WANXIU_PASS='<万秀独立密码>' \
     HQ_USER=hq-ops HQ_PASS='<总部独立密码>' \
     LOGISTICS_USER=logistics-ops LOGISTICS_PASS='<配送独立密码>' \
     npm start
     ~~~
3. 浏览器按业务角色分别访问三个独立入口（入口之间无角色切换按钮，互不可见对方功能）：
   - **顾客点单端**：`http://127.0.0.1:8787/` — 选门店 → 选河粉、规格与配菜 → 加购物袋 → 模拟付款 → 查看「我的订单」。
     - 说明：当前顾客端 `clientId` 仅为本机浏览器/设备的演示客户端标识，用于本机演示订单分流，**不是**真实身份认证（不可防冒用，亦不作为生产级身份鉴权）；顾客查单接口仅返回 `mini` 渠道订单，禁止查询线下 `pos` 订单。真实微信用户身份认证（基于微信登录态/服务端换取身份）规划在 **v0.6** 接入。
   - **门店工作台**：`http://127.0.0.1:8787/store` — 每家门店使用独立账号登录并校验授权门店（跨店或篡改 `storeId` 返回 `403` 且不签发令牌），仅可操作本店后厨订单、线下开单（POS 演示单）及工厂采购商城（模拟余额或模拟扫码付款，B2B 款不混入顾客流水）。
     - 库存与退款预留规则：下单即占用河粉与配方配菜库存（15 分钟有效）；门店标记手动售罄仅拦截新下单，售罄前已占用库存的待付款单在有效期内仍可完成模拟付款（预留规则）。退款严格区分财务退款与库存退回：仅未制作（`paid`）订单退款自动回补原料库存，已进入制作中/待取餐/已完成（`preparing`/`ready`/`completed`）订单退款仅记财务退款，不自动回补原料库存。
   - **总部运营端**：`http://127.0.0.1:8787/hq` — 总部账号明确为**全门店管理员**（区域分级授权留待 **v0.6 RBAC**），登录后首页按门店汇总展示当日付款订单数、有效收银（元）、模拟退款与待结算金额（与服务端结算规则统一，含前序未结流水及跨日退款抵扣），点击门店卡进入该店详情视图查看收银流水与订单明细（支持模拟退款），并可在首页执行 T+1 模拟结算（按门店处理符合条件的前序未结流水及退款抵扣，非仅所选对账日订单，模拟生成结算批次，次日为预计结算日，非真实到账）、修改顾客端首页宣传横幅以及推进工厂供货备货、发车、分拨与到店。
4. 总部「工厂供货与配送」按备货、发车、分拨站、到店推进；门店实收签字后才入库。用[采购配送五分钟验收](docs/supply-operations.md#五分钟验收路径)测短少冲销和顾客端恢复可售。

## 三类账号改密、演示模式门禁与会话安全说明

门店、总部与配送接口强制校验服务端签发的内存会话令牌（`Authorization: Bearer <token>`）；旧 `x-demo-role` / `x-demo-store` 自报请求头不再作为授权依据，未登录、伪造/失效令牌或跨角色/跨店访问受保护接口均返回 `403`。

### 1. 环境变量配置与改密要求（门店 / 总部 / 配送三类全覆盖）

- **真实密码严禁进入代码仓库**；必须通过启动环境变量或部署密钥注入。
- **三类账号（门店、总部、配送）以及各门店之间不得共用密码**；服务端检测到共用密码时将拒绝启用冲突账号登录。
- **登录门禁**：无论是否开启 `DEMO_MODE=1`，未配置完整用户名与密码的登录入口均返回 `503`。演示环境必须单独注入 `DEMO_STORE_LONGXU_USER/PASS`、`DEMO_STORE_WANXIU_USER/PASS`、`DEMO_HQ_USER/PASS`、`DEMO_LOGISTICS_USER/PASS`；这些账号仅在演示模式下启用。旧公开演示账号名退役，请使用新的独立身份；不要复用旧库中的公开兼容账号。
- **自定义配置优先**：如设置该角色或门店的自定义用户名/密码，即不使用专用演示凭证；配置不完整仍拒绝启用。持久化个人改密以数据库为权威；配置关闭后的撤销不可恢复旧会话。
- **试点禁用配送登录入口**：若试点暂不使用配送员登录，在非 `DEMO_MODE` 下不配置 `LOGISTICS_USER`/`LOGISTICS_PASS` 即默认不启用；也可显式设置 `DISABLE_LOGISTICS_LOGIN=1`（或 `ENABLE_LOGISTICS_LOGIN=0`），使 `/api/auth/logistics/login` 与 `role=logistics` 登录入口一律返回 `403`。

| 账号类别 | 独立入口 / 接口 | 环境变量（按类/按店独立改密） | 演示环境变量（需自行设置，不得提交） |
|---|---|---|---|
| 顾客端 | `/` | 无需登录（`clientId` 仅作本机演示标识，**非真实身份认证**；真实微信身份见 **v0.6**） | — |
| 门店账号（梧州龙圩店） | `/store` / `POST /api/auth/store/login` | `STORE_LONGXU_USER` / `STORE_LONGXU_PASS`（或 `STORE_ACCOUNTS` JSON 映射） | `DEMO_STORE_LONGXU_USER` / `DEMO_STORE_LONGXU_PASS` |
| 门店账号（梧州万秀店） | `/store` / `POST /api/auth/store/login` | `STORE_WANXIU_USER` / `STORE_WANXIU_PASS`（或 `STORE_ACCOUNTS` JSON 映射） | `DEMO_STORE_WANXIU_USER` / `DEMO_STORE_WANXIU_PASS` |
| 总部账号（全门店管理员） | `/hq` / `POST /api/auth/hq/login` | `HQ_USER` / `HQ_PASS`（全门店管理员权限；区域分级授权留待 **v0.6 RBAC**） | `DEMO_HQ_USER` / `DEMO_HQ_PASS` |
| 配送账号 | `POST /api/auth/logistics/login` | `LOGISTICS_USER` / `LOGISTICS_PASS`（可设 `DISABLE_LOGISTICS_LOGIN=1` 禁用入口） | `DEMO_LOGISTICS_USER` / `DEMO_LOGISTICS_PASS` |

- `STORE_ACCOUNTS` 服务端映射示例（支持按门店对象映射或账号数组映射）：
  ~~~sh
  STORE_ACCOUNTS='{"longxu":{"user":"lx-ops","pass":"<龙圩独立密码>"},"wanxiu":{"user":"wx-ops","pass":"<万秀独立密码>"}}'
  ~~~

### 2. 会话有效期、登出与 403 区分机制

- **令牌有效期**：默认 **12 小时**（`43200` 秒，≤ 24 小时），可通过环境变量 `SESSION_TTL_SECONDS`（或 `SESSION_TTL_MS`）按需缩短或调整；过期后 `/api/auth/me` 返回 `401`，受保护业务接口返回 `403`。
- **登出处理**：前端调用 `POST /api/auth/logout` 失败时，仍会立即清除本机 `sessionStorage` 令牌及内存敏感数据并返回登录页，同时明确提示“服务端退出未确认”，不做静默成功假象。
- **403 精确区分**：已登录门店端/总部端收到 `403` 时，会自动校验 `GET /api/auth/me`：若返回 `401`（会话过期或失效），立即清除本地敏感数据并退回登录页提示重新登录；若返回 `200`（会话有效但权限不足），则保持登录态并明确提示权限拒绝。

**微信原生小程序**：保持上面的服务运行；在微信开发者工具导入 `miniprogram` 目录，用测试号/正式 AppID 按工具要求本机预览。详见 [小程序运行说明](miniprogram/README.md)。目前已用模拟微信运行时验证 JavaScript 逻辑，微信开发者工具及真机尚待验收。离线样单仅在设备本地，不进入总部。网页版不需要微信账号。

## 新版资金走查

- [梧州连锁试点手册](docs/chain-launch-playbook.md)：主体、点单与收银、资金路径、T+1、试点和签约验收。
- [样板门店通关手册](docs/store-operations.md)：店员、工厂和总部每日怎么操作。
- 运行 `node pilot/run.mjs` 看资金链路；`npm test` 已纳入 pilot 测试（也可单独运行 `node --test pilot/*.test.mjs` 重跑验证）。该模块独立模拟持牌支付机构和银行凭证，不调用任何外部支付。

## 文件地图

| 路径 | 内容 |
|---|---|
| miniprogram | 微信原生 WXML/WXSS/JS、首页宣传插图和点餐流程（人民币元显示） |
| web | 三个独立网页入口（`/` 顾客点单、`/store` 门店工作台、`/hq` 总部运营）与共用样式/工具 |
| server | 本机演示 HTTP 服务、按店绑定会话认证与越权校验、样例菜单、整数分记账、采购和模拟结算 |
| tests | 越权与三端隔离、交易、原料签收入库、配送时效、余额、退款与会话回归测试 |
| [验收与迭代](docs/product-draft.md) | P0 验收、上线后的数据与门店职责 |
| [正式支付设计](docs/payment-production.md) | 微信支付官方能力、总部看账、T+1 合同及验收清单 |

检查全部 JS/MJS 语法并运行全部自动化测试（含 `tests` 与 `pilot`）：

~~~sh
npm run check
npm test
~~~

数据在 `.data/demo.json`，默认不进 Git；要跑一套新的演示，用独立解压目录启动。端口已占用时，须在服务端及小程序配置中同步修改。不要把这版接到现有商户、现有小程序后台或现有服务器。
