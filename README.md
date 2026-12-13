# capy-composer-status

在 Capy 桌面端**输入框下方那一行**显示当前会话的统计行：轮次、步数、模型用时、工具调用用时、输出 tokens 与 tok/s；悬停展开分项。

不需要 API Key。数据来自 Capy 客户端**自己的 store worker**——就是界面右下角显示「9.1M tokens」的那条数据链路。

## 原理（参考 ByteRax/zcode-token-usage-statusbar）

ZCode 那个插件不改官方插件系统，而是直接动客户端渲染层：往渲染进程塞脚本，在 `body` 下建一个 `position:fixed` 元素，每帧读输入框的 `getBoundingClientRect()` 贴在输入框下方（不往 React 布局里插 DOM，样式挂在元素内部），数据则另走客户端自己的本地数据源。

Capy 桌面端对应做法：

1. **页面脚本** `assets/capy-statusbar.js`：注入在 `_shell.html` 的 `<head>` 里，先于应用代码执行。它负责（a）建状态条、（b）把 `Worker` / `SharedWorker` 的 URL 从 `store.worker-<hash>.js` 改写到 `capy-store-tap.js`。
2. **抓包副本** `assets/capy-store-tap.js`：原 `store.worker-<hash>.js` 的内容，前面拼上 `worker-tap.js`。它在 worker 里包一层 `WebSocket` / `fetch`，把含 `jamId` 的 JSON 帧通过 `BroadcastChannel("capy-statusbar")` 转给页面。
3. 页面收到帧后递归扫描出会话事件（`{jamId, kind, payload, createdAt}`），按 jamId 归并去重，统计轮/步/用时/tokens。
4. 全程不读凭据、不发外部请求：抓到的内容只在渲染进程 → worker 之间走 BroadcastChannel。

## 位置怎么算

![状态条](docs/preview-bar.png)

- 锚点只认 `[data-thread-chat]` 里的 `[data-slot="composer"]`（取最靠下的那个），所以图片查看器、批注浮层里不会另外挂一条。
- 竖直：居中对齐到 `[data-slot="composer-rail"]`（「模型 / 设备 / tokens」那一行），没有 rail 时退回输入框底边到 dock 底边的区间。
- 水平：先对准输入框中线；会压到左右控件时，量出那一行的空白区间（`rail` 内所有可见子元素，纵向与这一行重叠过半即算边界），在里面居中并留 10px 空隙。
- 塞不下就逐档降级文案（`轮 · 步 · 模型用时 · 工具用时 · 输出 tokens · tok/s` → 越来越短），最小档还塞不下就落到 dock 下方；再没空间就隐藏，绝不硬压住旁边的控件、也不跳到输入框上方。

## 安装 / 卸载

```bash
python install.py                 # 安装或更新（自动探测 Capy 安装目录）
python install.py --dry-run
python install.py --remove
python install.py --root D:\Apps\Capy
```

改完必须**完全退出** Capy（托盘/菜单退出，只关窗口不算）再打开。

Capy 自动更新会替换整个 `resources/renderer/`（`store.worker` 的 hash 也会变），更新后重跑一次 `python install.py` 即可。

## 口径

| 字段 | 口径 |
| --- | --- |
| 轮 | `kind: message` 且来自人类的事件数 |
| 步 | `tool_result` 事件数与 assistant 里 `tool_use` 块数取较大者 |
| 模型用时 | assistant 事件 `createdAt - payload.startedAt` 之和（限 1 小时内） |
| 工具调用用时 | `tool_result` 的 `durationMs` 之和（缺失时退回 assistant 侧 `calls[].durationMs`） |
| 输出速度 | `Σusage.outputTokens ÷ Σ(请求 startedAt → createdAt)`，含首字等待；客户端不下发逐 token 增量帧，所以不做实测解码速度 |
| 输入/输出/缓存 tokens | assistant 事件 `payload.usage` 累加 |

TTFT 客户端数据里没有（服务端只在 admin 面板按天聚合），所以不做假数字。

## 悬停分项

![悬停分项](docs/preview-tooltip.png)

## 诊断

条右侧 ⚙ → 「复制诊断」，会把当前 jam 的事件数、各 kind 计数、每种 kind 的 payload 字段名、通道计数复制到剪贴板。字段名不对时靠这个对齐。

## 验证

`test/` 里是自测：

```bash
cd test && python serve.py          # 8899 端口，起假页面
# 另开一个装好 Playwright 的目录
cp run.mjs . && node run.mjs        # 驱动真实 Chrome
```

`mock.html` 复刻 `[data-thread-chat]` / `composer` / `composer-rail` 结构和左右芯片，`run.mjs` 往 BroadcastChannel 灌合成事件，核对：条与输入框同中线、竖向落在 rail 中线、左右芯片零重叠、窄窗降档、悬停分项、设置面板、浮层里不出现。`mock-shell.html` + `mock-script.html` 用来验证 `install.py` 写进 `_shell.html` 的形式。

真机（Capy 客户端内）效果仍需重启后人工确认——条上的 ⚙ →「复制诊断」可以核对几何与事件计数。
