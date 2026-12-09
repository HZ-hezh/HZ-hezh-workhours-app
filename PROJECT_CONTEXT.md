# PROJECT_CONTEXT.md — 打卡记工时（本地离线 PWA）

## 核心约束
- 纯本地离线存储（IndexedDB Schema v2，`DB_VERSION = 1`），不依赖后端服务器。
- 核心工时计算在 `src/core/calc.js`（严格整数分钟运算），改动 UI/存储不触碰核心计算公式。
- `WHMETA` 水印元数据协议保持不变。

## 关键模块索引
- `src/core/calc.js`：整数分钟工时计算、规则快照、早到起算与下班四舍五入。
- `src/core/status.js`：班次状态推导与日历徽章（`缺` / `加` / `班` / `调` / `休`）。
- `src/core/storage.js`：IndexedDB 单事务读写、孤儿照片清理、多人档案隔离管理。
- `src/core/media-share.js`：原生桥接钩子（`registerNativePhotoSaver` / `registerNativePhotoSharer`）、系统分享、剪贴板图片复制。
- `src/ui/components.js`：通用弹窗、全屏图片灯箱（原图比例 + 双指/双击缩放 + 拖动）、密码输入框。
- `src/ui/clock-flow.js`：打卡对话框、全屏实时水印相机（前置默认、独立水印时间修改）。
- `src/ui/calendar-tab.js`：月历网格、日详情抽屉。
- `src/ui/settings-tab.js`：全局规则、数据备份、隐藏入口（连点版本号 3 次 + 密码 `000` 解锁相机水印时间开关）。
- `src/main.js`：应用入口、顶部多人切换器与首次选人引导。

## 多人数据隔离与旧数据无损迁移方案
- **不升级 IndexedDB Schema 大版本**（维持 `DB_VERSION = 1` / Schema v2，每个人的库均包含相同的 `records`、`photos`、`photo_blobs`、`locations`、`meta` 5 个 object store）。
- **隔离方式**：采用「每人独立 IndexedDB 库名」+ `localStorage` 档案索引（key: `wh_profiles_v1`）：
  - 档案结构：`{ activeId: string, profiles: [{ id, name, dbName, createdAt }] }`
  - 首个档案直接绑定默认库名 `workhours_local_db`；后续新建人员绑定 `workhours_local_db__<profileId>`。
- **旧数据无损迁移**：
  1. 首次升级后检测到 `wh_profiles_v1` 不存在时，先只读检查旧库 `workhours_local_db` 是否已有记录或设置。
  2. 若旧库已有数据：自动登记为默认档案（名称取旧 `settings.workerName` 或 `默认人员`，`dbName: 'workhours_local_db'`），**旧记录、照片、设置零丢失、零搬迁风险**。
  3. 若旧库为空（全新安装）：弹出「选择 / 新建使用人」引导，用户输入姓名后绑定至 `workhours_local_db` 并同步写入 `workerName`。
- **切换与删除**：
  - 切换人员：关闭当前 `IDBDatabase` 连接 → 切换 `activeDbName` → 清理孤儿照片 → `store.reloadFromDb()`，数据完全隔离不串库。
  - 删除人员：强制二次确认后，调用 `deleteDB(profile.dbName)` 彻底删除该人员独立库并从索引移除；若删的是当前激活人员，自动切至其余人员或提示新建。

## UI 规范（高对比工业极简风）
- **色彩体系**：页面底色 `#F5F6F8`，纯白卡片 `#FFFFFF` 配 `1px solid #E2E5EC` 细边框（零厚重阴影、零装饰渐变）；主操作色安全橙 `#F97316`（浅底文字态 `#C2410C` 满足 WCAG AA），主文字 `#111827`，次要文字 `#374151`，辅助说明 `#6B7280`。语义状态色（缺 `#DC2626` / 加 `#C2410C` / 班 `#15803D` / 调 `#1E3A8A` / 休 `#6B7280`）均配文字徽章，不单靠颜色传意。
- **排版与数字焦点**：中文遵循 `line-break: strict`、禁用斜体、正文字号 `>= 12px`、标签 `>= 11px`；所有时钟、工时总计、天数、金额及时间戳统一启用 `tabular-nums` 等宽数字并放大主视觉字号（首页时钟 `46px`、在岗计时 `32px`、统计卡片 `20px`、日历汇总 `15px`）。
- **间距与布局层级**：严格 4/8px 栅格（卡片内距 `16px`、英雄卡 `20px`、区块间距 `12px`、列表行高 `>= 48px`）。首页采用「顶部状态与时钟 → 中部工时账本与工具栏 → 底部拇指区主打卡操作坞（`.home-action-dock`）」。
- **移动端热区与安全区**：顶部标题栏、底部导航栏、抽屉底栏与全屏相机均适配 `env(safe-area-inset-*)`；首页底部主打卡按钮高度 `58px`（`>= 52px`），抽屉主确认按钮 `>= 52px`，常规触控热区 `>= 44px`；适配 `375×812` 至 `430×932` 全主流手机视口无横向溢出与底部遮挡。

