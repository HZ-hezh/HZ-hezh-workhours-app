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

## UI 规范（温润纸墨·苔青工作台）
- **色彩体系**：页面底色温润宣纸 `#F7F5F0`（宽屏外框 `#EAE6DD`），卡片纯白 `#FFFFFF` 配 `1px solid #E5DFD5` 细边框与极轻纸感阴影；主操作色深苔青 `#0F5C4D`（浅底 `#E8F3EF`、描边 `#B7D8CE`），温润墨色文字 `#1C1917` / `#44403C` / `#6E6861`（WCAG AA）。语义状态色（缺 `#C23B2B` / 加 `#B45309` / 班 `#0F5C4D` / 调 `#314E7A` / 休 `#6E6861`）均配文字徽章。
- **排版与动效**：中文 `line-break: strict`、禁用斜体、全站数字启用 `tabular-nums`；所有动效严格仅动 `transform` / `opacity`，统一 `cubic-bezier(0.23, 1, 0.32, 1)` 且时长 `<= 300ms`，按钮按压 `scale(0.97)`，入场从 `scale(0.95) + opacity: 0` 起步，`:hover` 限定 `@media (hover: hover) and (pointer: fine)`，`prefers-reduced-motion` 降级仅淡入。
- **相机与存图交互**：实时水印相机秒开（先挂载取景层、后台并行定位），默认前置镜头与轻度自然美颜（可开关，仅作用于画面不影响水印与 OCR）；单点「存相册」直接保存（原生相册 → 移动 PWA 系统分享存储图像 → 纯英文数字文件名下载），不打开图片查看器。
- **移动端热区与安全区**：顶部栏、底部导航、抽屉底栏与全屏相机均适配 `env(safe-area-inset-*)`；主按钮 `>= 52px`、触控热区 `>= 44px`，`360px` / `375px` / `430px` 视口零横向溢出。

