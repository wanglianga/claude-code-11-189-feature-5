# 车站广播校听台 · 交班批次制作

车站值班员交班前的浏览器校听台。除既有的「两版换乘广播（R1/R2）读稿 → 试听 → 完整校听 → 停止 → 签认」外，本交付新增 **交班批次制作台（第 ③ 区）**：把正式交班记录的 **八段各一分钟已签认录音**（`archive-0..7.wav`，声标 200–480Hz 依次编码段序，合计 480s）按按下「制作」瞬间锁定的录音与顺序，零重编码拼接为可离线复听的 WAV；支持 **短批（前两段先交接）/ 整班八段 / 勾选自定义**、**制作中取消（取消后永不出现成品）**、**成品下载与页面内复听**、以及 **同名未签更正稿 R3（760Hz）补签后只影响下一批** 的快照隔离。

技术栈：React 19 + TypeScript + Vite 6，纯前端单页 + 零依赖 Node 静态/网络成型服务器（4Mbps、100ms RTT、第二段 +350ms）。**本项目为前端形态，无后端账号体系，没有测试账号，打开即用**；签认与补签状态仅持久化在浏览器 `localStorage`。按任务约定，前端项目不提供 Swagger/OpenAPI。

---

## 1. 题面要求 → 实现与验证对照

| 题面要求 | 实现 | 自动化核对（`npm run test:batch`，67 项全过） |
| --- | --- | --- |
| 批量制作已签认广播为离线 WAV | `src/audio/handover.ts` 逐段抓取 → 解析 PCM16 → 统一 44 字节头 + 各段 data 块零重编码拼接为 Blob；`HandoverPanel.tsx` 提供短批/整班/自选入口 | 三个成品均经 Playwright 下载到 `scripts/e2e/results/downloads/`，Node 与断网浏览器双重复核 |
| 按下制作时的录音及顺序即本批内容，后续补签只影响下一批 | `startBatch` 在点击当刻对名册做深拷贝快照（文件/顺序/版号/声标固化到 `BatchRecord.items`）；补签只替换当前名册第 2 段，不触碰任何已建批次 | 场景 3：B03 制作到第 3 段时补签 R3，B03 快照与下载文件仍是 R2 八段（200→480，无 760）；场景 4：补签后新建 B04 才含 `archive-replacement.wav`（第 2 段 760Hz） |
| 取消后该批次不能再出现可用成品 | 每批独立 `cancelFlags` + `AbortController`；制作循环在每个分块/段边界检查；取消即置 `cancelled`，不创建 Blob/锚点；异步循环确认取消后也不留 artifact | B02 取消后立即无下载锚点，等待 2.5s 仍无成品；服务端日志见 `archive-1.wav` 中止记录；DOM 下载锚点始终恰好 3 个（四个批次中仅 3 个成品） |
| 4 倍 CPU 降速 Chromium，同一窗口边试听边制作 | 单个 Playwright 上下文/页面完成全部场景；CDP `Emulation.setCPUThrottlingRate={rate:4}`；短批与整班轮都在试听播放中制作，整班轮在制作到第 4 段时点击全局「停止」 | 环境 Chromium 159.0.8154.6（Playwright 1.65.2 自带缓存修订 1255）；停止点击往返 115ms，停止后按 AudioContext 音频时钟严格判定有声完整窗 = 0，无补播 |
| 从开始制作到成品可下载，相邻画面更新间隔 ≤ 180ms | 进度只原地变异、由 rAF 组件直读直绘（不触发 React 高频重渲染）；计量帧不进 React store；抓取分块与段间用 MessageChannel 让出主线程；无旧页面那种百万级同步编码循环 | 页面内注入单一 rAF 记录器，按批次 `performance` 时钟窗口切片：最终轮四个制作窗口峰值分别 83.3 / 133.4 / 83.4 / 66.7ms，**预算口径最大值 133.4ms ≤ 180**，超限帧数 0 |
| 断网打开实际下载的文件，核对八段顺序、版号、总时长 | `scripts/e2e/offline-verify.html` + `browser.newContext({offline:true})` + `setInputFiles(实际下载文件)`：`<audio>` 读元数据起播、`decodeAudioData` 后 Goertzel 分段识别；`scripts/e2e/wav-check.mjs` 再做 Node 侧独立核对 | 离线上下文 `netBlocked=true`（localhost 不可达）；短批 120s `[200,240]`；换稿批 480s `[200..480]`；R3 整班 480s `[200,760,280..480]` |
| 分别核对取消、换稿、重开一批的成品归属 | 批次卡片独立展示快照清单、版号、状态、下载/复听；报告 `scenarios.allBatches` 与服务端请求日志交叉核对 | B01 短批 R2/2 段、B02 取消/R2/8 段无成品、B03 换稿中补签仍 R2/8 段、B04 重开 R3/8 段；三个 Blob URL 互不相同 |
| 短批与整班的完成等待与峰值内存 | 脚本记录页面时钟 `startedAtPerf→readyAtPerf`；250ms 采样 `/proc/*/status` VmRSS，500ms 经 CDP `Performance.getMetrics` 采 JS 堆 | 最终轮：短批等待 **8.14s**、渲染进程 RSS 峰 **192.6MB**；整班等待 **31.88s**、RSS 峰 **253.7MB**（见 §4 表） |
| 同一班样本先做前两段交接，再做整班并在进行中停止试听 | 「制作前两段（短批·先交接）」一键锁定名册前两段；「制作整班八段」锁定全部；全局「停止」同时停两版校听与交班试听/复听，不影响制作 | 场景 1 与场景 4 按题面顺序在同一页面会话完成；整班轮停止的是 `handover-play-1` 起听的 60s 200Hz 广播 |

## 2. 样本与声标编码

`public/samples/`（构建时由 Vite 原样拷入 `release/samples/`）：

| 文件 | 时长 | 规格 | 声标频率 | 含义 |
| --- | --- | --- | --- | --- |
| `archive-0.wav` … `archive-7.wav` | 各 60.000s | 16kHz / 16bit / mono / PCM | 200 + 40×i = 200/240/280/320/360/400/440/480 Hz | 正式交班记录八段，频率即段序机读编码；拼接成品 480s、15,360,044 字节（14.65 MiB） |
| `archive-replacement.wav` | 60.000s | 同上 | 760 Hz | 与第 2 段同稿名的**未签更正新稿（R3）**；补签前不进入任何批次，补签后只进入新批次且替换第 2 段 |
| `handover.json` | — | 名册元数据（段标题/版号/声标/新稿说明） | — | 前端名册与快照的数据来源 |
| `R1-a/b.wav`、`R2-a/b.wav`、`manifest.json` | 各 0.8s | 同上 | R1=260/340，R2=440/520 | 既有「两版换乘广播校听」场景，仍由第 ①②④⑤⑥ 区与 `test:e2e` 覆盖 |

八段 archive 样本与本题复现附件 `/task-input/fixture.zip` 中的样本同规格、同编码（仓库内附带的是附件原始 WAV 字节；`scripts/generate-samples.mjs` 可零依赖重新生成等价样本，非整数周期音可能有 ±1 LSB 舍入差异，不影响频率/时长核对）。网络成型服务器对 `/samples/*.wav` 统一施加 4Mbps 匀速推送（每 8KiB / 16ms 一块）与 100ms TTFB，因此整班八段顺序抓取的等待主要由网络成型决定（约 8×3.9s ≈ 32s），短批两段约 8s——这正是题面要记录的两种交接完成等待。

## 3. 本地启动

需要 Node.js 22（仓库按容器内 `/opt/node-22`（v22.14.0）验证；系统 Node 22 亦可）与 npm 10。**无测试账号，打开即用。**

```sh
npm ci                 # 按 package-lock 安装（npm 源已配置为 npmmirror）
npm run gen:samples    # 可选：重新生成全部合成样本与 manifest/handover.json（仓库已附带）
npm run build          # tsc --noEmit 类型检查 + vite build，产物在 release/
```

### 方式 A：发布静态版 + 网络成型服务器（验收推荐形态）

```sh
npm run serve:release  # node server/throttle-server.mjs，托管 release/，监听 127.0.0.1:8765
# 浏览器打开 http://127.0.0.1:8765/
```

服务器另暴露只读/复位接口：`GET /__requests`（音频请求与字节/中止日志）、`GET /__reset-log`。

### 方式 B：Vite 开发态

```sh
npm run dev            # http://127.0.0.1:5173/ ，vite-plugin-shaped-audio 施加与生产一致的网络成型
```

### 方式 C：Docker 一键启动

```sh
docker compose up --build
# 打开 http://127.0.0.1:8765/
```

多阶段 `Dockerfile`：构建期 `node:22-alpine` 内 `npm ci --registry=https://registry.npmmirror.com` → `node scripts/generate-samples.mjs` → `npm run build`；运行期镜像仅含 `node:22-alpine`、`release/` 与 `server/`，`docker-compose.yml` 映射 8765 并设置 `HOST=0.0.0.0 PORT=8765`。

> 诚实说明：当前验收容器内**没有 docker CLI 与 Docker 守护进程**（`docker info` 不可用），因此未实际构建镜像；已在宿主等价路径完整执行 `npm ci` → `gen:samples` → `build` → `serve:release`，并跑通下列两套 Playwright 验收。Dockerfile/Compose 已按一键启动要求交付，在有 Docker 的环境可直接 `docker compose up --build`。

## 4. 本题自动化验收（4×CPU 降速 Chromium，同一窗口）

```sh
npm run build
npm run test:batch     # 交班批次全场景，自动起停 throttle-server，写 scripts/e2e/results/batch-report.json
```

脚本 `scripts/e2e/batch-run.mjs`（配合 `scripts/e2e/wav-check.mjs` 与 `scripts/e2e/offline-verify.html`）用**一个浏览器、一个页面会话**按题面顺序执行：短批前两段（同时起听第 1 段）→ 整班制作中取消 → 整班制作中补签 R3 换稿 → 补签后重开 R3 整班并在制作到第 4 段时点击全局停止 → 三个实际下载文件的断网核对 → 批次归属与服务端日志交叉核对 → 整页截图。最近一次在交付构建上的运行：**67 项核对全部通过、0 失败**（日志标记 `BATCH_ALL_DONE: true`，进程退出 0），机器可读结果见 `scripts/e2e/results/batch-report.json`，截图 `scripts/e2e/results/batch-console-final.png`，下载原件在 `scripts/e2e/results/downloads/`（`short-first2-R2.wav`、`swap-mid-sign-R2.wav`、`full-shift-R3-after-resign.wav`）。

最终轮实测（CDP CPU throttling rate=4；Chromium 159.0.8154.6；headless；视口 1280×1100）：

| 轮次/批次 | 内容与归属 | 首次得到可打开成品等待 | 制作窗口 rAF 相邻帧峰值（预算 180ms） | 渲染进程 RSS 峰值 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 短批 B01 | R2 前 2 段 `archive-0/1`（200/240Hz），120s / 3,840,044B | **8.14s** | **83.3ms**（超限 0 帧） | **192.6 MB** | 制作期间第 1 段试听实际响起；成品复听输出新鲜 200Hz 帧，可再次点击停止 |
| 取消 B02 | R2 整班 8 段快照，第 1 段完成、第 2 段抓取在途时取消 | —（无成品） | 133.4ms（取消窗口） | — | 点击后状态同步 `cancelled`（Playwright 点击往返 480ms，含动作性检查；处理函数同步）；2.5s 后仍无锚点/artifact；服务端 `archive-1.wav` 中止 |
| 换稿 B03 | 点击制作时冻结 R2 八段；制作到第 3 段时补签 R3 | **32.26s** | **83.4ms** | —（会话内累计） | 下载件 480s、次序 200→480、无 760；文件名 `交班批次_R2_8段_B03.wav`；补签后名册第 2 段才变 R3/760 |
| 整班 B04 | 补签后重开：R3 名册（第 2 段 `archive-replacement` 760Hz，其余不变） | **31.88s** | **66.7ms**（窗口含中途停止点击） | **253.7 MB**（全部 Chromium 进程 RSS 和峰 775.7MB；CDP JS 堆峰 6.0MB，PCM/Blob 缓冲在 V8 堆外） | 制作到第 4 段时停止正在试听的 200Hz 广播：状态 `stopped`，AudioContext 音频时钟严格判定动作后有声完整窗 **0**；制作不被停止影响，正常出成品；复听首段 200Hz 可停 |

四个「制作开始→成品可下载」窗口的帧峰最大值为 **133.4ms**（此前一轮同构建族运行最坏 133.2ms），均满足 ≤180ms 且有余量。帧间隔由 `addInitScript` 注入的单一 rAF 记录器采样，按批次的页面 `performance` 时钟窗口（起点 `BatchRecord.startedAtPerf`，终点为下载锚点出现后两帧）切片；应用内各批次卡片与顶部指标显示同一预算口径。会话级原始 rAF 最大值可能因窗口外的整页截图/480s Blob 复听解码而变大（最终轮 216.7ms），不属于题面限定的制作窗口，报告中以 `sessionRafMaxGapMsOutsideWindows` 单独留痕。

**断网核对**：另建 `offline:true` 浏览器上下文，通过 `file://` 打开 `scripts/e2e/offline-verify.html`，用 `setInputFiles` 载入 Playwright 实际保存的下载文件——页面内 `<audio>` 读取到的时长分别为 120 / 480 / 480s，`OfflineAudioContext`/`AudioContext.decodeAudioData` 解码后按 60s 段 Goertzel 识别声标，序列与上表一致；同时脚本在 Node 侧用 `wav-check.mjs` 直接解析下载字节（WAV 头、PCM、逐段主频、760/240 能量比）独立复核，结论一致。

回归：既有两轮冷开校听 E2E 仍全部通过——

```sh
npm run test:e2e       # Playwright 驱动本机 Chromium，自动起停服务器；29 项核对，最近运行退出 0、“全部核对通过”
```

覆盖 R1/R2 起声 ≤1.2s、接缝零静音、4Mbps/450ms 第二段成型、换版三重失效、停止无补播、听错版不可签认、签认持久化与服务端字节交叉核对；结果写 `scripts/e2e/results/report.json`。

## 5. 手动验收路径（人工）

1. `npm run build && npm run serve:release`，打开 `http://127.0.0.1:8765/`，滚到「③ 交班批次制作」。
2. 名册表展示八段正式 R2 记录（频率 200–480Hz）与下方虚线框中的同名未签 R3 新稿（760Hz）；点任意行「试听」可听 60s 声标，右侧计量表实时显示主频/功率。
3. 点「制作前两段（短批·先交接）」：卡片出现进度条与「取消本批」；可同时点第 1 段「试听」，观察进度与 rAF 帧峰指标不超过 180ms、停止按钮始终可点。
4. 成品卡片出现「⬇ 下载离线 WAV」与「▶ 成品复听」；下载文件可用任意播放器断网打开，应为 120s、两段 200/240Hz。
5. 点「制作整班八段」，途中点「取消本批」：卡片变为「已取消 · 无成品」，无下载/复听入口，刷新前也不会迟到。
6. 再点「制作整班八段」，制作途中点虚线框「补签此更正稿（R3）」：名册第 2 段立即变为 R3/760，但当前批次卡片快照与最终下载仍是旧 R2 八段；之后再点「制作整班八段」，新批次第 2 段才是 760Hz。
7. 整班制作途中点页面上方第 ② 区红色「停止」（或本区「停止试听/复听」）：正在试听的广播立即静音且无补播，批次继续完成。
8. 三个成品均可「成品复听」（浏览器内 Blob 播放，不依赖网络）；下载的 WAV 拷到断网机器可直接播放。

## 6. 目录结构（本次新增/改动以 ★ 标注）

```
├── Dockerfile / docker-compose.yml / .dockerignore      # 一键容器交付
├── index.html / vite.config.ts / tsconfig.json
├── vite-plugin-shaped-audio.ts                          # dev 态同款网络成型
├── package.json                                         # ★ 新增 test:batch 脚本
├── public/samples/
│   ├── manifest.json + R1/R2 四段 wav                   # 既有两版校听样本
│   ├── handover.json                                    # ★ 交班八段名册 + R3 新稿元数据
│   ├── archive-0..7.wav                                 # ★ 八段各 60s 正式记录（200..480Hz）
│   └── archive-replacement.wav                          # ★ 同名未签 R3 更正稿（760Hz）
├── public/worklet/output-meter.js                       # 25ms 输出监测（主频/功率/音频时钟）
├── src/
│   ├── main.tsx                                         # ★ 并行加载 manifest/handover，装配两个控制台，全局停止联动
│   ├── App.tsx                                          # ★ 插入 HandoverPanel，区段重编号
│   ├── HandoverPanel.tsx                                # ★ 批次制作台（名册/补签/进度 rAF 直绘/批次卡片/复听计量）
│   ├── style.css                                        # ★ 批次面板样式
│   └── audio/
│       ├── engine.ts / types.ts                         # 既有 R1/R2 令牌化校听引擎（未改语义）
│       ├── handover.ts                                  # ★ 批次快照/零重编码拼接/取消/帧监测/试听复听
│       └── handover-types.ts                            # ★ 交班领域类型与 180ms 预算常量
├── server/
│   ├── shape-audio.mjs                                  # 4Mbps/100ms/+350ms 成型与请求日志（对所有 /samples/*.wav 生效）
│   ├── shape-audio.d.mts
│   └── throttle-server.mjs                              # 零依赖发布服务器
├── scripts/
│   ├── generate-samples.mjs                             # ★ 扩展：同时生成八段 archive 与 R3 新稿、handover.json
│   └── e2e/
│       ├── run.mjs                                      # 既有两轮冷开 29 项回归
│       ├── batch-run.mjs                                # ★ 交班批次 67 项验收 + 等待/内存/帧预算测量
│       ├── wav-check.mjs                                # ★ 下载 WAV 字节级/Goertzel 顺序版号时长核对
│       ├── offline-verify.html                         # ★ 断网 file:// 浏览器内解码核对页
│       ├── screenshot.mjs
│       └── results/                                     # report.json / batch-report.json / 截图 / downloads/
└── release/                                             # 构建产物（gitignore；E2E 前需 npm run build）
```

## 7. 说明与限制

- 所有音频均为合成恒幅纯音声标，用于机读核对顺序/版号与实际播出，不是真人广播录音；界面文案与 `handover.json` 的段标题为值班场景占位。
- 批次 WAV 采用「同源 PCM 直接拼接 + 新 WAV 头」，对本工程同规格（16kHz/16bit/mono）样本字节级保真、无重编码损失；若将来接入异构格式，`handover.ts` 的 `extractPcm16` 会显式拒绝非 PCM16/mono 并将批次置为 `error`（不会产出错误成品）。
- 批次记录与成品 Blob 保存在当前页面会话内存中（下载文件持久在磁盘）；补签状态与既有试听签认一样持久化于 `localStorage`，刷新后补签名册保留、批次列表重置（可重新制作；题面验收在同一窗口会话内完成）。
- 自动化依赖 Playwright 1.65.2 与本机缓存的 Chromium 修订 1255（`npm ci` 后无需另下载浏览器）；`test:batch` 与 `test:e2e` 都会自行起停 8765 端口服务器，不要同时运行。
- 本项目为纯前端/全静态形态，按任务约定不提供 Swagger/OpenAPI UI；无测试账号。
