# 打卡记工时 App — DESIGN.md（v2 原生现代工具重塑版）

本设计规范严格按序结合 `ui-ux-pro-max` → `ios-design-guidelines` + `android-design-guidelines` → `unslop`（含 CJK 排版规则）制定，仅覆盖视觉与交互表现层，严禁改动任何工时计算、识别、去重与本地存储业务逻辑。

---

## 1. 产品设计方向（Direction）

- **产品定位（Product）**：面向装修与现场施工人员的本地离线打卡记工时工具，单手 2 步完成日常上下班打卡与批量对账。
- **界面气质（Character）**：利落、准确、克制、高频使用不累眼。
- **视觉语境（World）**：原生移动系统工具质感（iOS Settings / Material 3 Surface）——极浅冷灰画布（`#F4F5F7`）承托纯白无重框圆角卡片（`#FFFFFF`），以发丝级分割线（`rgba(15, 23, 42, 0.06)`）替代粗边框与套娃灰框，拒绝陈旧暗绿+米黄、彩色发光与任何装饰性渐变。
- **视觉焦点（Moments）**：
  1. 首页顶部「今日 / 本周 / 本月」大号等宽工时读数条与进行中班次计时卡；
  2. 全屏实时水印相机取景层（`100vw × 100dvh` 沉浸取景 + 顶部安全区翻转镜头 + 左下角高对比实时时钟与中文地址水印卡）。
- **专属标志细节（Signature）**：3px 钴蓝左侧状态条（仅用于进行中班次卡与水印相机实时状态卡，一眼区分活跃态与常规信息）。

---

## 2. 色彩系统（Color Tokens & WCAG AA >= 4.5:1）

单一冷灰中性色阶 + 单一清晰品牌强调色（钴蓝）+ 克制的语义色（红/琥珀仅用于缺卡与加班提示）。

| Token | Value | 用途 | 对比度基准 |
|------|-------|------|-----------|
| `--bg-outer` | `#eaedf2` | 宽屏桌面外围底色 | — |
| `--bg-canvas` | `#f4f5f7` | 页面主画布（浅冷灰） | — |
| `--bg-card` | `#ffffff` | 无重框圆角主卡片、抽屉、弹窗表面 | — |
| `--bg-subtle` | `#eef0f4` | 分段控制器底槽、次级按钮、输入浅底 | — |
| `--ink` | `#111827` | 主标题、核心数字、主正文 | > 16:1（白底） |
| `--ink-secondary` | `#374151` | 表单标签、次级正文、列表项标题 | > 10:1（白底） |
| `--ink-muted` | `#5b6678` | 辅助说明、日期副标、单位、分组头 | > 5.7:1（白底） |
| `--border` | `rgba(15, 23, 42, 0.06)` | 卡片微描边、Grouped List 发丝分割线 | 克制通透 |
| `--border-strong` | `rgba(15, 23, 42, 0.14)` | 输入框与描边按钮边界 | >= 3:1 非文字边界 |
| `--primary` | `#1a5ce0` | 主操作按钮、选中态、当前日期、核心强调 | > 5.6:1（配 `#fff`） |
| `--primary-soft` | `#edf3ff` | 激活导航底、今日单元格轻底 | — |
| `--red` | `#d92d20` | 缺卡/缺照徽章、删除、重复/冲突拦截 | > 5.0:1（白底） |
| `--amber` | `#b45309` | 加班徽章、待微调提示、手动校准标签 | > 5.0:1（`#fffbeb` 底） |
| `--green` | `#15803d` | 正常完班徽章、定位成功标签（仅状态） | > 5.1:1（白底） |
| `--slate` | `#475569` | 调休徽章、历史地点标签 | > 6.4:1（`#f1f5f9` 底） |
| `--rest` | `#64748b` | 休息日徽章、空状态文案 | > 4.6:1（白底） |

---

## 3. 排版层级与数字对齐（Typography & CJK）

- **零外链离线原生中文栈**：`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", Roboto, sans-serif`。
- **三档收敛排版**：
  - **一级（标题与核心数字）**：页面标题 `19px / 700`，核心工时统计 `22px / 700`，`letter-spacing: -0.02em`。
  - **二级（正文与操作）**：表单与按钮 `14–16px / 500–600`，行高 `1.5`，`letter-spacing: 0`。
  - **三级（辅助说明与标签）**：分组标题与轻量说明 `12–13px / 400–500`，日历工时最小 `11px`，绝不低于 `11px`。
- **CJK 规范**：`<html lang="zh-CN">`，全局 `line-break: strict`，标题 `text-wrap: balance`，禁用斜体。
- **数字等宽**：全应用时间、工时、统计读数、日历日期与时间输入框强制 `font-variant-numeric: tabular-nums`。

---

## 4. 组件重构规范（去套娃、去肥胖胶囊）

1. **三段式原生底部抽屉（Bottom Sheet）**：
   - 顶部视觉把手条 + 固定标题栏（`flex: 0 0 auto`）+ 发丝底线；
   - 中间独立垂直滚动区（`flex: 1 1 auto; overflow-y: auto; overscroll-behavior: contain;`），底部预留充足呼吸留白；
   - 底部固定安全区操作栏（`padding-bottom: max(16px, calc(12px + var(--safe-bottom)))`），杜绝按钮遮挡说明文字。
2. **紧凑原生分段控制器（Segmented Control）**：
   - 午休预设（`不扣 / 1h / 2h / 自定义`）、批量角色（`上班 / 下班 / 附件`）、计工模式（`正常计工 / 全天加班 / 指定加班窗`）、调休模式与附件用途统一收敛为浅灰底槽 + 白色浮起选中滑块，彻底淘汰臃肿大圆角胶囊。
3. **取消套娃灰框与虚线占位**：
   - `.settings-hint` 去除嵌套灰底边框，改为控件下方克制说明小字；
   - `.empty-state` 去除虚线边框，改为柔和无框浅灰提示卡。
4. **设置页原生分组列表（Grouped Inset List）**：
   - 浅灰背景 + 独立纯白圆角分组卡片 + 项间发丝级分割线，列表行高 `>= 48px`。

---

## 5. 双平台人机基线（iOS HIG + Android Material 3）

- **触控热区**：全应用交互按钮、分段选项与输入框严格 `>= 44px`（底部 Tab 栏 `>= 52px`，主按钮 `>= 48px`，照片角标 `×` 通过 `::after` 扩展 `>= 44×44px` 命中区）。
- **输入防缩放**：所有 `<input>` / `<select>` / `<textarea>` 锁定 `font-size: 16px`，杜绝 iOS Safari 聚焦自动放大。
- **安全区避让**：顶栏、底栏、底部抽屉操作栏与全屏相机上下栏全面适配 `env(safe-area-inset-*)`。
- **克制动效**：仅过渡 `background-color, border-color, color, opacity, transform`（`150ms cubic-bezier(0.22, 1, 0.36, 1)`），遵循 `prefers-reduced-motion`，禁止循环脉冲与 `transition: all`。
