# PulseProtocol · 脉冲协议

**v1.0.0** · 3A 质感 WebGL2 / Three.js 浏览器第一人称射击游戏 · **100% 程序化资产（零外部素材）**

> 风暴暮色下的 80 m × 60 m 立体港区「TIDEGATE-7 潮门七号脉冲中继站」：穿过集装箱堆场、登上高台变电区与重型装配厂房，依次切断三座脉冲中继节点，在防守波次中活下来，登上靠泊的快艇撤离。

游戏全部画面（几何体、PBR 材质贴图、模板贴花、天空与海面、雨丝与体积光、枪械手套、机械敌人）与全部音效音乐均由代码在浏览器运行时程序化生成，没有任何图片 / 模型 / 音频等外部素材文件。构建产物是**单个可离线双击运行的 `dist/index.html`**。

---

## 目录

- [亮点特性](#亮点特性)
- [技术栈](#技术栈)
- [快速开始](#快速开始)
- [操作说明](#操作说明)
- [玩法流程](#玩法流程)
- [URL 调试钩子](#url-调试钩子)
- [全局接口](#全局接口)
- [自动化验证 `npm run verify`](#自动化验证-npm-run-verify)
- [零外部素材与合规](#零外部素材与合规)
- [项目结构](#项目结构)
- [性能说明](#性能说明)
- [版本里程碑](#版本里程碑)
- [文档](#文档)
- [License](#license)

---

## 亮点特性

- **完整战役闭环**：标题 → 6 s 入场 → 自由行动 → 三个顺序锁定的中继节点（S-1 高台变电区 / B-2 室内装配仓 / J-3 南侧栈桥，靠近按住 `E` 7.0 / 7.5 / 8.0 s 切断，触发防守波次）→ 快艇 6 s 靠泊 → 登艇结算（时间 / 命中率 / 击杀 / 评级）→ 重新接入 100% 重置。死亡 2.5 s 倒计时重新接入；另有**无尽防守模式**（`?mode=endless`，波次预算逐波递增）。
- **一座可立体漫游的港区**：11.5 m 主装配厂房（可走双坡屋顶与全高内腔）+ 南墙 4 段折返外梯塔（可一路登顶）+ 6.5 m 高空管廊天桥（格栅检修走道 + 管顶可站立）+ S-1 高台甲板（两座楼梯、完整护栏与碰撞）+ 3 座贯通集装箱通道 + 多条集装箱堆叠窄巷 + 双储罐 + 2 台 24–26 m 岸桥龙门吊 + 围栏外隔离港区远景（55 件远景建筑、外圈龙门吊、灯塔与储罐）。
- **49 种程序化道具**：叉车、猎犬/无人机装配工装台、工具车、柴油发电机组、IBC 吨桶、托盘与木箱堆、沙袋墙、工程皮卡、红色闸阀水泵组、电缆盘、储罐、灯塔等；静态几何按材质全局合批，仓库内 57 件陈设全部落地。
- **英雄武器 PR-9「Undertow」脉冲卡宾枪**：毫米级程序化几何（八边形透明红点镜、倒角沟槽 T1/T2 导轨、左 M-LOK 战术手电、7 槽前握把、四叉消焰器、8 肋枪托）、放样分指双色战术手套、弹簧后坐与 55% / 45% 后坐分配、逐帧换弹关键帧、**Sprint-to-Fire**（奔跑中开火/瞄准立即收枪回正并在姿态到位前暂缓首发射击；非奔跑状态零延迟瞬发）。
- **3 类纯机械敌人**：黄蜂四旋翼（PD 飞行 + 3D 障碍避让）、猎犬四足（交替对角步态 + 解析 IK）、哨塔炮台（伺服瞄准 + 运行时量测落座）。共享刚性蒙皮骨架、解析命中球与弱区、遮挡判定、攻击令牌导演（同时开火上限 2–3）。
- **渲染管线**：自定义 9-pass HDR 后处理（无 EffectComposer）、PCSS 软阴影（8 点遮挡搜索 + 16 点 PCF）、动态光源池、GPU MRT 烘焙 PBR 材质（50 配方 + 运行时世界空间湿润/三平面补丁）、湿沥青整路平面反射、Gerstner 海面、18000 条逆光微雨 + 屋顶高度图遮蔽与逐雨丝剔除、室内外环境探针。
- **VFX**：5 个 Draw Call 封顶的池化系统（贴花 / 碎片 / 弹壳 / 受光烟尘 / 叠加火花与曳光）；金属、混凝土、木料、水面四类表面差异化反馈；碎片受完整重力落到真实支撑面并反弹静止。
- **音频**：Web Audio 实时 DSP，75 个配方 / 131 个变体全部程序化合成，5 轨分层音乐，室内外卷积混响，45 声部池，支持自动声学自检 `audio.selfTest()`。
- **工程质量**：零外部素材静态审计 + 无头浏览器 44 个页面用例 / 647 项断言全自动回归（含单文件 `dist` 冒烟）；内置分项性能剖析器 `window.__perf()`。

---

## 技术栈

| 层 | 选型 |
|---|---|
| 渲染 / 引擎 | Three.js `0.187`（WebGL2 / GLSL ES 3.0，自定义 `RawShaderMaterial` 管线） |
| 应用 | 原生 ES Modules（无前端框架），模块化注册 + Event Bus |
| 构建 | Vite 8 + `vite-plugin-singlefile`（单文件离线产物） |
| 音频 | Web Audio API（全程序化 DSP） |
| 测试 | Node + `playwright-core`（无头本机 Edge / Chrome） |

需要 Node.js `^20.19.0 || >=22.12.0`（Vite 8 要求）。

---

## 快速开始

```powershell
npm install        # 安装依赖（three / vite / vite-plugin-singlefile / playwright-core）
npm run dev        # 开发服务器 http://127.0.0.1:5173
npm run build      # 单文件离线构建 → dist/index.html（约 1.40 MB / gzip ≈ 405 KB）
npm run preview    # 预览构建产物 http://127.0.0.1:4173
npm run verify     # 自动 build → 静态审计 → 无头实机校验 + 截图 → verify-out/
```

**直接游玩**：构建后用浏览器（Chrome / Edge 等支持 WebGL2 的桌面浏览器）直接打开 `dist/index.html` 即可，无需服务器、无需联网、无任何外部请求。也可以把 `dist/index.html` 作为 Releases 附件分发。

**`npm run verify` 说明**
- 需要本机安装 Edge 或 Chrome（可用环境变量 `CHROME_PATH` 指定可执行文件路径）。
- 默认先执行 `npm run build`；加 `-- --no-build` 可复用现有 `dist/index.html`。
- 无头浏览器使用 SwiftShader 软件渲染，完整跑完约 1 小时（取决于 CPU），期间 CPU 占用较高。
- 结果输出到 `verify-out/report.json` 与若干验收截图 `verify-out/*.png`（均为生成物，不入库）。

开发辅助脚本：

```powershell
node scripts/shot.mjs "?show=render&shot=1&q=high" verify-out/hero.png 400   # 抓单张截图
node scripts/crop.mjs in.png out.png 100 100 400 300 2                       # 裁剪并放大截图
```

---

## 操作说明

| 输入 | 功能 |
|---|---|
| `W` `A` `S` `D` | 移动 |
| 鼠标 | 视角（点击画面进入 Pointer Lock；被拒绝时可按住左键拖拽转向、右键拖拽瞄准） |
| 鼠标左键（或 `Enter`） | 开火（全自动 600 RPM） |
| 鼠标右键（按住） | 开镜瞄准（ADS，红点光学镜） |
| `Shift` + 前进 | 冲刺（奔跑中开火 / 开镜立即收枪回正；松开后约 0.25 s 恢复） |
| `Space` | 跳跃 |
| `C` / `Ctrl` | 下蹲 |
| `R` | 换弹（可被近战/冲刺等打断；中途打断不补弹） |
| `F` | 枪托近战 |
| `E`（按住） | 交互：切断中继节点 / 登艇撤离 |
| `P` / `Esc` | 暂停菜单（切换画质 `low / medium / high / ultra`、调节鼠标灵敏度、重新接入） |

另支持触屏（虚拟摇杆 + 按钮，摇杆推到底即冲刺）与游戏手柄（RT 开火 / LT 瞄准 / LS 冲刺 / A 跳跃 / X 换弹等）的基础输入。

---

## 玩法流程

1. **接入**：标题界面点击「接入」进入 6 s 入场镜头（点击或 `Space` 可跳过），落位在南侧栈桥（出生点 `[8, 0, 44]`）。
2. **切断三座脉冲中继节点**（必须按顺序，节点上的协议灯会提示锁定状态）：
   - `S-1` 高台变电区（经 A/B 两座楼梯登上甲板，按住 `E` 7.0 s）
   - `B-2` 室内装配仓（主厂房内，按住 `E` 7.5 s）
   - `J-3` 南侧栈桥中继塔（按住 `E` 8.0 s）
   - 按住 `E` 期间会被正在进行的波次打断节奏：松手或离开 2.4 m 范围超过 0.6 s 宽限，进度回退；每次切断都会触发一轮防守波次。
3. **撤离**：三节点全部切断后，快艇约 6 s 靠泊栈桥南端，走到登艇点按住 `E` 1.5 s 登艇进入结算面板（用时 / 命中率 / 击杀 / 评级）。
4. **失败与重开**：生命归零后 2.5 s 倒计时可重新接入（从最近的检查点继续）；落入海面扣 25 HP 并拉回安全点。结算面板的「重新接入」会 100% 重置整局（目标、波次、弹药、生命、敌人与全部特效池）。
5. **无尽防守**（`?mode=endless`）：直接落位堆场中央，波次预算逐波递增（上限 26，令牌 2→3），生命归零即结算。

敌人为纯机械单位：**黄蜂**（四旋翼无人机，俯冲/点射）、**猎犬**（四足机器犬，近身扑咬）、**哨塔**（固定炮台，预警后短点射）。被击中护甲时不会留下静态弹孔；击杀即释放攻击令牌并触发爆炸残骸。

---

## URL 调试钩子

所有钩子都通过地址栏查询参数使用（可组合，例如 `index.html?shot=1&q=low`）：

| 参数 | 说明 |
|---|---|
| `?show=render` | 渲染管线展台（材质球阵 / 门洞墙与立柱 / 体积光 / 后处理对比） |
| `?show=mats` | 材质展台（36 个干/湿球、贴花板、发光板、围栏与格栅） |
| `?show=props` | 49 种道具展台（`camPresets = overview / front / back / side`） |
| `?show=weapon` | PR-9 武器展台：`?wpose=hip\|ads\|reload\|fire`（可配合 `__setShot({ wpose, fxage })` 定格） |
| `?show=fx` | VFX 展台（金属 / 混凝土 / 水洼靶区自动循环演示） |
| `?show=enemies` | 敌人展台（黄蜂悬停云台 / 猎犬台阶步态 / 哨塔扫描） |
| `?show=ground` | 地面展台（水洼平面反射与溅水，`camPresets = puddle / low / seams`） |
| `?show=backdrop` | 远景展台（Gerstner 海、天空、天际线，`camPresets = sea / skyline / shore`） |
| `?show=level` | 完整关卡 `TIDEGATE-7`（`camPresets = v1 / v2 / v3 / v4 / v5 / grand / top`） |
| `?mode=endless` | 直接进入无尽防守模式 |
| `?shot=1` | 确定性捕获模式（固定 `q=test` 等效、关闭动态分辨率、跳过标题、默认关闭环境巡逻）；与 `?autostart=1` 等连用可直达自由行动 |
| `?cam=x,y,z,lx,ly,lz` | 锁定相机位置与注视点 |
| `?seed=<数字或字符串>` | 确定性随机种子（默认 `4207`） |
| `?dt=<秒>` | 固定帧步长（0 < dt ≤ 0.1） |
| `?q=low\|medium\|high\|ultra\|test` | 强制画质档位（非法值自动回退） |
| `?autostart=1` | 跳过标题与入场直入自由行动 |
| `?noaudio=1` / `?noweapon=1` | 挂载静音桩 / 隐藏武器视图模型 |
| `?ambient=1` | 在 `?shot=1` 模式下也强制开启环境巡逻敌人 |
| `?bench=1` 或 `#bench` | 30 s 相机飞越 + 遥测叠层（`?benchdur=N` 可设 1–300 s） |

---

## 全局接口

浏览器控制台 / 自动化脚本可直接访问 `window` 上的以下对象：

| 全局 | 说明 |
|---|---|
| `__G` | 共享上下文：`G.modules`（全部模块实例）、`G.tables`、`G.quality`、`G.version`、`G.events` 等 |
| `__ready` / `__readyFrame` / `__frames` | 启动完成标志（严格在第 2 帧置真）/ 帧计数 |
| `__errors` / `__fatal` | 收集到的错误列表 / 致命错误信息（健康时为 `null`） |
| `__stats()` | 实时渲染与运行统计：`calls / tris / geos / tex / programs / res / scale / advanced / softShadows / adapt / fps / quality / state / errors` |
| `__perf()` | 分项性能剖析：最近 90 帧均值的帧耗时、各模块 CPU 耗时 `cpu.modules`、各渲染 Pass（`world / shadow / mirror / view / post / readback`）的 `ms / calls / tris`、回读计数 |
| `__setShot({ cam, fov, exposure, wpose, fxage })` | 动态覆盖相机 / 视场角 / 曝光 / 武器姿态（传 `null` 恢复） |
| `__bench` | `#bench` 飞越遥测结果（`done / samples / avgMs / medianMs / p99Ms / fps / calls / tris`） |
| `await __G.modules.audio.selfTest()` | 音频离线声学自检（响度 / 峰值 / 削波 / 声部） |

---

## 自动化验证 `npm run verify`

`scripts/verify.mjs` 是完整的自动化验收脚本：

1. **重新构建**：执行 `npm run build` 生成 `dist/index.html`。
2. **静态合规审计**：扫描 `src/**/*.js`、`index.html` 与 `dist/index.html`，断言不存在 `data:image/`、`data:audio/`、`;base64,` 等 Base64 素材偷渡、外链 `<script src>` / `<link href>` / `url(http)` / `@import`、或 `.glb / .png / .mp3 ...` 资源导入；打包产物只允许 Three.js 自带的 w3.org 命名空间常量。
3. **隔离托管**：本地 HTTP 服务器**只**托管 `dist/` 目录（`src/`、`node_modules/` 不可访问）；每个页面用例全程监控网络请求，断言零外部请求、零 `data:`/`blob:` 资源请求、零失败加载、零 HTTP ≥ 400。
4. **实机用例**：以无头浏览器跑 44 个页面加载、647 项断言，覆盖全部 URL 钩子与展台、关卡几何审计（落地 / 互穿 / 导航连通 / 支撑高度 / 视线与碰撞体）、武器与弹道、机械敌人 AI、音频指纹、任务 FSM（战役全流程 / 无尽模式 / 暂停 / 重开 / 结算）、性能架构（阴影与反射剔除、空间哈希、AI 视线缓存、雨滴缩放、零逐帧回读、Sprint-to-Fire）等。
5. **`dist` 冒烟三连**：再对单文件产物执行 `?shot=1`、`?show=render&shot=1&q=high`、`?bench=1&benchdur=3` 三项冒烟。

结果写入 `verify-out/report.json` 与截图；`verify-out/` 为生成目录，不纳入版本管理。

---

## 零外部素材与合规

- 仓库内**没有任何**二进制素材文件（无图片、模型、音频、字体、视频）。
- 运行时不发起任何外部网络请求；`dist/index.html` 可完全离线运行。
- 所有几何体、UV、顶点色、PBR 贴图、贴花图集、天空、海面、音效与音乐均由 `src/` 中的代码生成。
- 运行时依赖仅 `three`；其余为构建 / 验证期开发依赖（`vite`、`vite-plugin-singlefile`、`playwright-core`）。
- 敌人全部为非人形的纯机械单位（四旋翼无人机 / 四足机器 / 固定炮台）。

---

## 项目结构

```text
.
├─ index.html                 入口页（只含 <canvas> 与启动叠层，脚本由 Vite 注入）
├─ vite.config.js             单文件离线构建配置
├─ package.json / package-lock.json
├─ DESIGN.md                  完整设计与实现文档（蓝图、数据表、模块契约、里程碑）
├─ README.md
├─ scripts/
│  ├─ verify.mjs              全自动验收脚本（构建 → 静态审计 → 隔离托管 → 实机用例 → dist 冒烟）
│  ├─ shot.mjs                开发期抓图助手（无头打开 dist 指定 URL 截图）
│  └─ crop.mjs                纯 Node PNG 裁剪/放大助手
└─ src/
   ├─ main.js                 入口：调用 core/boot.js
   ├─ core/                   上下文 / 启动循环 / 输入 / 玩家 / 战斗 / 游戏 FSM / 遥测与性能剖析 / 质量预设 / 数据表
   │  └─ tables/              6 张数据表：prop-sizes · material-recipes · audio-table · enemy-tune · quality-presets · flow-config
   ├─ render/                 渲染管线：9-pass HDR 后处理 / PCSS 阴影 / 天空 / 光源池 / 展台
   ├─ mats/                   材质系统：23 族 GLSL + GPU MRT 烘焙 / 贴花图集 / 运行时材质补丁
   ├─ world/                  世界：几何库 / 49 种道具 / 关卡装配 / 静态屋顶高度图 / 雨溅剔除盒 /
   │                          物理（AABB + 空间哈希 + 三角面 BVH）/ 地面反射 / 远景海天 / 关卡几何
   ├─ weapon/                 PR-9 武器：程序化建模 / 材质 / 弹簧运动学 / 换弹 / 光学红点 / Sprint-to-Fire
   ├─ vfx/                    五池 VFX（贴花 / 碎片 / 弹壳 / 烟尘 / 叠加与曳光）+ 程序化图集
   ├─ enemies/                黄蜂 / 猎犬 / 哨塔：刚性骨架与程序化运动、命中体、攻击令牌导演
   ├─ audio/                  Web Audio DSP 原语、75 配方 / 131 变体、分层音乐、混音与自检
   └─ ui/                     统一工业风 UI（标题 / HUD / 暂停 / 结算 / 触屏）
```

> 以下目录为**本地生成物或私有资料**，已在 `.gitignore` 中排除、不会上传：`node_modules/`、`dist/`、`verify-out/`、`真实反馈/`、`参考图/`、`.claude/`、`*.log`。

---

## 性能说明

- 内建 `window.__perf()`（以及 `#bench` 叠层）可直接读取各渲染 Pass 与各模块的逐帧耗时。
- 主要优化：按需 GPU→CPU 曝光回读（500 ms 节流，空闲帧零回读）；围栏外远景低模且不参与阴影与平面反射；太阳阴影视锥紧贴主场范围、阴影按画质档位降频；物理 4 m 空间哈希；敌人 AI 视线改 AABB 扫掠 + 约 12 Hz 交错缓存（精确三角面 BVH 只用于玩家真实子弹）；碎片静止后零查询；雨滴实例数按画质档位缩放。
- 30 s `#bench`（`?bench=1&q=low`，无头 SwiftShader 纯 CPU 软件渲染 960×540 内部 672×378）参考值：271 样本、平均约 500 ms/帧、p99 约 0.83 s。这是软件渲染基准，不代表硬件 GPU 上的帧率。

---

## 版本里程碑

| 阶段 | 内容摘要 |
|---|---|
| Phase 0–4 | 工程骨架、9-pass HDR 渲染、GPU 烘焙 PBR 材质、TIDEGATE-7 关卡与物理、湿地面反射与雨 |
| Phase 5–7 | PR-9 武器与 5 池 VFX、黄蜂/猎犬/哨塔机械敌人、Web Audio DSP 音频、完整任务 FSM 与统一 UI、`#bench` |
| Phase 8–10 | 黄金黄昏暴雨美术升级、宏大港区建筑群、真实三角面 BVH 弹道、无限细节打磨与多轮结构修复 |
| Phase 11–11e | 连续八轮实机试玩反馈：结构 / 物理 / 遮挡 / VFX / 音频细节收净，全画质性能优化，Sprint-to-Fire 奔跑开火姿态一致性 |
| **v1.0.0** | 封板版本（2026-12-24）：647 项全量回归通过，单文件离线产物 `dist/index.html` |

每轮改动的详细数据与验收断言见 `DESIGN.md` §4.4。

---

## 文档

- [DESIGN.md](DESIGN.md) — 完整设计文档：世界观、关卡坐标蓝图、数据表结构、模块契约、URL 钩子、各阶段审计数据与回归结果。

---

## License

本项目尚未声明开源许可证（默认保留所有权利）。如需以开源许可证发布，请在仓库根目录补充 `LICENSE` 文件（例如 MIT 或 Apache-2.0）。
