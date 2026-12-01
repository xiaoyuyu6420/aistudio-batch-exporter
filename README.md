# AI Studio Batch Exporter

批量导出 Google AI Studio 全部会话为 Markdown。浏览器油猴插件一键打包 zip，配套 Node 命令行对已抓取数据按内容类型任意重新导出。

**核心特性：选择性导出** —— 用户消息 / 思考过程 / 模型回复三个勾选框任意组合，比如"只要我说过的话"、"只要模型的思考"、"对话不要思考"。

## 功能一览

- **批量导出全部会话** → 单个 zip（每会话一个 md + 索引 + 失败清单）
- **三个勾选框自由组合**：只导思考时自动附上触发它的用户问题作背景，读起来不迷路
- **不滚动页面**：SPA 内点击导航 + 官方接口响应捕获，百级会话分钟级完成，698 轮超长会话也是秒级抓全
- **生成图不丢数据**：AI Studio 的生成图是加密内嵌存储，本工具以 `.b64` 加密原件留存并在文中标注位置
- **时间信息**：会话头部标注「最后更新」（全量覆盖）；逐条消息时间戳数据源有则标注（精确到分钟）
- **命令行二次加工**：`export-select.mjs` 对已抓取的原始数据重新导出，7 种内容组合 + `--merge` 合并单文件（喂 AI 当语料）

## 安装（浏览器插件）

前置：浏览器装好 [Tampermonkey](https://www.tampermonkey.net/) 扩展（Edge / Chrome / Firefox 均可）。

1. **Greasy Fork 一键安装（推荐）**：打开 <https://greasyfork.org/scripts/608407-ai-studio-batch-exporter> → 点「安装此脚本」，之后新版本自动更新。

   或者直接从 GitHub 安装：打开脚本直链，Tampermonkey 会自动弹出安装页 → 点「安装」：

   <https://raw.githubusercontent.com/xiaoyuyu6420/aistudio-batch-exporter/main/ai-studio-batch-exporter.user.js>

   也可以：下载本仓库的 `ai-studio-batch-exporter.user.js`，**直接拖进浏览器窗口**安装。

2. 打开 [aistudio.google.com](https://aistudio.google.com)，页面右下角出现「⚡ AI Studio Exporter」面板即装好。

## 使用（插件）

- **批量导出**：进入左侧 History 页 → 面板上点「批量导出全部会话 (.zip)」→ 页面自动逐个打开会话（地址栏变化属正常）→ 完成后自动下载 zip。中途再点一次按钮 = 停止并导出已完成部分。
- **导出当前会话**：进入任意对话页 → 点「导出当前会话 (.md)」。若提示未捕获到数据，F5 刷新后再点。
- **选择内容**：面板上勾选 用户消息 / 思考 / 回复 的任意组合，两种导出都生效。至少勾一项。

## 命令行工具（对已抓取数据重新导出）

抓取过一次后（`raw-rpc/*.json` 原始数据 + `all-sessions.json` 清单在本地），之后想换格式、换内容组合**不需要再开浏览器**：

```bash
node export-select.mjs --user          # 只导出用户消息
node export-select.mjs --think         # 只导出思考（自动附背景问题）
node export-select.mjs --reply         # 只导出回复正文
node export-select.mjs --user --reply  # 对话不要思考
node export-select.mjs --merge         # 任何组合都可加 --merge：额外合并成单个大文件
node parse-all.mjs                     # 全量格式（USER / MODEL / 折叠 Thinking）→ sessions/
```

输出到 `exports/<组合名>/`，每会话一个文件 + 索引。

### 批量抓取（进阶，可选）

`batch-run.mjs` 供有浏览器自动化环境（Playwright/CDP 接管已登录页面）的用户复跑全量抓取，核心是可直接复用的 `HOOK_JS`（document-start 时机 hook XHR/fetch 捕获会话数据）。多数用户用上面的浏览器插件就够了。

## 原理（一句话）

AI Studio 打开某个会话时，官方前端会通过内部 RPC 一次性拉回全量对话数据；插件在页面加载最早期挂好网络监听，然后用"点击会话列表 → 等数据到达 → 返回列表 → 下一个"的循环借页面自己的手批量采集——不需要逆向鉴权重放接口（Google 的 XD3 校验也无法从外部复现），也不依赖页面滚动渲染。

## 隐私与边界

- 全部逻辑在**你自己的浏览器/本地**运行，数据只写入浏览器下载的 zip 或本地文件，不经过任何第三方服务器
- 请仅用于导出**你自己账号**的会话
- 生成图无法还原为图片明文（官方加密存储），只能留存 `.b64` 原件，将来可解时无需重抓
- 逐条消息时间戳在 AI Studio 数据源里本身稀疏（导入的旧内容通常没有），缺失处自动省略

## 开发

```bash
node test-userscript.cjs   # 自包含测试：合成数据校验渲染 / 内容过滤 / zip 输出，无任何真实隐私数据
```

## License

[MIT](LICENSE)
