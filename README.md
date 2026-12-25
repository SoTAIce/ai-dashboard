# AI 看板

把闲置安卓手机变成 AI 用量和进度看板。电脑和手机不需要在同一个网络：电脑把数据推到你的服务器，手机从服务器实时读取。

```
电脑（采集器） ──HTTPS──▶ 你的服务器（中转） ◀──HTTPS 实时推送── 手机（网页看板）
```

- **五个页面，左右滑动**：总览 / Claude / Gemini / 会话进度 / 设置
- **自定义主题**：6 套配色预设（墨夜、纯黑、森林、落日、纸白、海盐）+ 2 套特效主题（2077 霓虹 HUD、田园像素农场），可改强调色、字号
- **看板功能**：屏幕常亮、自动翻页、夜间调暗、额度到 80% / 95% 各提醒一次、按最近速度预测额度多久用完
- **额度走势**：「统计」页显示最近 30 天 Claude、Antigravity、Codex 每天最高用到多少，可以在「设置」页导出 CSV
- **测试**：`node --test`（不用装任何东西）
- **全部零依赖**：只需要 Node.js 18 以上，不用 `npm install`
- **形象**：Codex 用 AI 重新绘制，设定参考 [ZipZipPipe](https://www.pixiv.net/artworks/148186519) 的 GPT 娘（白发龙娘）二创形象，不是 OpenAI 官方角色

## 数据从哪里来（订阅用户）

| 内容 | 来源 | 说明 |
|---|---|---|
| Claude 5 小时 / 7 天额度和重置倒计时 | 官方用量接口 `api.anthropic.com/api/oauth/usage`，后台每 10 分钟读一次（`claudeLimitsIntervalMin` 可改，最少 5），遇到限流（429）停 10 / 20 / 40 / 60 分钟再读；Claude Code 状态栏的 `rate_limits` 作为补充 | 官方数值，不用开着会话也会更新。令牌取自 `~/.claude/.credentials.json`，没有的话（只用桌面版）读 Claude 桌面版的加密令牌缓存（Windows，DPAPI 解密，只读、不上传）。令牌过期时打开一下 Claude 桌面版或 Claude Code 即可续期。诊断：`node agent.mjs claude` |
| Antigravity 5 小时 / 每周额度和重置倒计时 | 本机 Antigravity 语言服务 | **非官方接口**，Antigravity 更新后可能失效。需要 Antigravity 开着、后台采集在运行。有多组模型时显示用得最多的那组 |
| Claude token 用量 | 本地会话记录 `~/.claude/projects/**/*.jsonl` | 只统计 Claude Code |
| Antigravity token 用量 | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | 只统计 Antigravity 桌面端 |
| Codex 额度、token 用量和任务 | [Tengen](https://github.com/SoTAIce/tengen) 的「手机看板」 | 采集器不读 Codex。没有收到过数据时不显示 Codex 卡片，见下面「和 Tengen 一起用」 |
| 会话进度、对话详情 | Claude Code / Antigravity 的 hooks | 运行中、需要你确认、已完成…… |

拿不到官方额度时，可以在看板「设置」里填一个参考值来估算。

上传的内容：统计数字、状态（项目文件夹名、工具名、正在执行的命令），以及每个会话最近约 20 条对话和思考摘要（用于点开会话看详情）。对话摘要在服务器上只放内存、不写硬盘，服务重启即清空；但会话卡片上显示的几项短文本（你这一轮指令的前 100 字、AI 回复的前 140 字、确认提示里要批准的命令）会随会话状态写进服务器的 `state.json`，会话结束后最多保留 12 小时。

---

## 第一步：部署服务器

需要一台有公网 IP 的服务器和一个域名。一定要上 HTTPS：不然口令和看板数据都是明文传输，手机浏览器的屏幕常亮、安装到主屏幕也只在 HTTPS 下可用。

**没有域名？用 DuckDNS 免费子域名**

1. 打开 [duckdns.org](https://www.duckdns.org)，用 GitHub 或 Google 账号登录。
2. 起一个子域名，例如 `myaidash`，得到 `myaidash.duckdns.org`。
3. 在 current ip 一栏填服务器的公网 IP，点 update ip。服务器 IP 固定的话只要填这一次。
4. 在云服务商的防火墙 / 安全组里放行 **80 和 443** 端口（Caddy 申请证书要用到 80）。
5. 下面 Caddyfile 里的域名换成 `myaidash.duckdns.org` 即可。

> DuckDNS 是免费的个人项目，没有服务保证。万一以后要换域名，改 Caddyfile、重启 Caddy，再在 App 设置页「更换服务器地址」就行。

```bash
# 1. 把整个 ai-dashboard 文件夹传到服务器，例如 /opt/ai-dashboard
cd /opt/ai-dashboard/server
cp .env.example .env
# 2. 生成两个随机口令，分别填进 .env 的 INGEST_TOKEN 和 VIEW_TOKEN
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
# 3. 试运行
node server.mjs
```

**HTTPS（推荐 Caddy，自动申请证书）**，`/etc/caddy/Caddyfile`：

```
dash.你的域名.com {
    reverse_proxy 127.0.0.1:8787
}
```

用 Nginx 的话，记得给 `/api/stream` 关掉缓冲：`proxy_buffering off;`，否则无法实时推送。（手机端也有兜底：50 秒没收到任何消息会自动重连并重新拉取数据。）

**开机自启（systemd）**，`/etc/systemd/system/ai-dashboard.service`：

```ini
[Unit]
Description=AI Dashboard relay
After=network.target

[Service]
WorkingDirectory=/opt/ai-dashboard/server
ExecStart=/usr/bin/node server.mjs
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now ai-dashboard
```

## 第二步：电脑上装采集器

把 `collector/agent.mjs` 放到电脑上一个固定位置（例如 `~/ai-dashboard/agent.mjs`），然后：

```bash
node ~/ai-dashboard/agent.mjs setup
```

它会创建 `~/.ai-dashboard.json`，**打开它，填上服务器地址和 INGEST_TOKEN**；并写入 Claude Code 的 hooks 和状态栏（`~/.claude/settings.json`）以及 Antigravity 的 hooks（`~/.gemini/config/hooks.json`），原文件都会先备份。重复运行会替换旧条目，不会重复添加。

接着设置开机自动运行后台采集（并立即启动）：

```bash
node ~/ai-dashboard/agent.mjs autostart
```

然后逐项检查：

```bash
node ~/ai-dashboard/agent.mjs doctor
```

**最后重启所有正在运行的 Claude Code 和 Antigravity**，新的 hooks 和状态栏才会生效。

工作方式：
- hooks 只把事件写进本地队列（`~/.ai-dashboard/`）、几十毫秒内返回，不会拖慢 Claude Code / Antigravity。后台按顺序发送，断网或服务器重启时会自动补发；服务器按事件产生的时间排序，状态不会因为网络先后乱掉。
- 状态栏每 60 秒刷新一次，所以 Claude 闲着时额度和倒计时也会更新。你原来如果有自定义状态栏，setup 会把它接上：显示内容不变，同时读取额度。
- 后台采集每分钟统计一次用量、读一次 Antigravity 额度、补发积压的事件。取消开机自启：`node agent.mjs autostart --remove`。

### 和 Tengen 一起用

[Tengen](https://github.com/SoTAIce/tengen) 可以把它里面的对话直接推送到这个看板（左下角「设置」→「手机看板」），Codex 的数据也只有它会送来。采集器还在运行时，在那里勾选「采集脚本也在这台电脑上运行」，两边就这样分工：

- **Tengen 里的对话**由 Tengen 上报，一个任务一张卡片，帮手的事也在上面。hooks 会自动跳过这些对话，不会出现两张卡片、响两次。
- **团队信息**：任务卡片上还会显示几个帮手各在做什么、完成了几个、检查有没有通过、是否已采用、一共用了多少 token。帮手的名字只在 Tengen 选「摘要」或「完整」时上传。
- **其他对话**，以及 **Claude 和 Antigravity 的额度、用量**，仍由采集器上报。
- **Codex 的额度和用量**由 Tengen 上报，用量只包括 Tengen 里的对话。关掉 Tengen 后，Codex 卡片会变灰，一周后不再显示。

**第一次接上，照这个顺序：**

1. **更新服务器**，见下面「更新服务器」。
2. **更新采集器**（装过才需要）：把电脑上的 `agent.mjs` 换成新的，再运行一次 `node agent.mjs setup` 和 `node agent.mjs autostart`。不更新的话，Tengen 里的对话会出现两张卡片。
3. **在 Tengen 里开启**：左下角「设置」→「手机看板」，填看板地址（`https://你的域名`）和 `INGEST_TOKEN`，点「测试连接」，再点「保存并开启」。手机上用的是 `VIEW_TOKEN`，别填反。
4. **确认**：手机打开看板，Tengen 里有对话在工作时，「会话进度」会出现卡片；三家额度读到后显示在「总览」。

### 在 App 里看完整内容并回应

看板卡片上只有一句话。安卓 App 和电脑上的 Tengen 配对后，「需要你确认」的弹窗和卡片上会多一个「去处理」，点开能看到**完整**的命令、改动、提问和分工。能直接允许这一次、拒绝、回答、同意或退回分工、停止。

- **配对**：在 Tengen 的「设置 → 手机看板」里点「配对手机 App」，用手机的系统相机扫码，核对两边的 6 位数字，在电脑上确认。二维码里没有任何口令。
- **加密**：内容在电脑和手机之间端到端加密（AES-256-GCM）。服务器只转交密文，没有密钥，只放内存，不写进 `state.json`。
- **页面装在 App 里**，不从服务器下载，运行在单独的进程。看板网页只能请 App 打开它，拿不到密钥，也看不到内容。
- **和负责人说话**：任务卡片上点「和负责人说话」，可以看最近 10 轮对话、发消息、用 `@` 点名帮手、同意计划。只有 Tengen 里的对话有这个按钮。
- **验证**：允许、回答、分工和发消息要先验证指纹或锁屏密码，一次管 10 分钟；拒绝和停止不用。手机没设锁屏时只能看、拒绝和停止，设好后要重新配对。
- **只能回电脑上允许的**：删除文件、动到项目以外、改系统设置、涉及密码密钥、发布等。完整列表见 Tengen 的使用指南。
- **取消**：在 Tengen 里点「移除手机」，立刻失效；只想关掉回应，就取消「允许手机回应」。
- 需要安卓 6 以上，服务器和 App 都要是新版。没更新时看板和以前一样，只是没有「去处理」。手机浏览器里没有这个功能。

### 更新服务器

在服务器上运行（装在 `/opt/ai-dashboard`、服务名是 `ai-dashboard` 时）：

```bash
curl -fsSL https://raw.githubusercontent.com/SoTAIce/ai-dashboard/main/server/update.sh | sudo bash
```

它会下载 GitHub 上的最新版，换掉 `server/` 和 `web/` 并重启。口令（`.env`）和已有数据（`state.json`）不动；旧版先备份到同一个文件夹，新版起不来会自动换回去。装在别处时，把 `sudo bash` 换成 `sudo DIR=你的文件夹 SERVICE=服务名 bash`。

### 额度走势

「统计」页的柱子是当天 5 小时额度的最高值，线是当天 7 天额度的最高值。到过 80% 的日子整列变黄，到过 95% 变红。点一下某天可以看准确数字。横着的手机一屏放不下，用左上角的「额度走势 / 用量复盘」切换（会记住；自动翻页时两块轮流显示），竖屏和电脑上两块都显示。

- **从更新服务器那天开始记录**，保留 30 天。没有收到额度的日子是空缺（小圆点），不是 0。只记官方额度，不记按参考值估算的数。
- **一天从几点开始，按看看板的设备所在时区**，和服务器时区无关。断网后补发的旧读数会算进它自己那一天。
- **导出**：电脑上打开 `https://你的域名/#admin`，「设置」→「额度走势」→「导出 CSV」，可以直接用 Excel 打开。
- 记录和其他数据一起存在 `state.json` 的 `quotaTrend` 里，三个来源记满 30 天通常约 20 KB。`state.json` 如果整个损坏，服务器会从空白开始，并把原文件另存为 `state.json.bad`。

自己取数据：`GET /api/quota-trend?tz=Asia/Shanghai`，口令和 `/api/state` 一样用 `VIEW_TOKEN`（`Authorization: Bearer …` 或 `&token=…`）。`tz` 是 IANA 时区名，不带时按服务器时区，不认识时返回 400。`days` 固定 30 项，从旧到新，最后一项是今天；百分比是 0–100 的整数，没有记录是 `null`；`gemini` 就是 Antigravity：

```json
{ "tz": "Asia/Shanghai", "today": "2026-12-25", "days": [
  { "date": "2026-12-25",
    "claude": { "five_hour": 83, "seven_day": 41 },
    "codex":  { "five_hour": 96, "seven_day": null },
    "gemini": { "five_hour": null, "seven_day": null } } ] }
```

### 额度读取出错时

Claude 令牌过期、本地代理没开、`agy` 找不到或没登录、接口格式变了，这些错误除了写进 `~/.ai-dashboard/agent.log`，还会连同「最后一次读成功的时间」一起上报。看板上对应的额度卡片会写明怎么修（例如「读取失败：令牌已过期，打开一下 Claude 桌面版或 Claude Code 让它续期」）和「数字停在 x 分钟前」，顶部横幅也会提示。修好后下一次读取成功，提示自动消失。

即使没有报错，某张卡片的额度超过 25 分钟没更新，也会单独变灰并提示，不用等整台电脑掉线。

### Antigravity 读不到额度时

额度来自官方命令行 `agy usage --json`。先确认 Antigravity 已登录，然后运行：

```bash
node ~/ai-dashboard/agent.mjs antigravity
```

它会打印 `agy` 的原始返回。`agy` 不在 PATH 里时，可以在 `~/.ai-dashboard.json` 里指定路径；这台电脑不用 Antigravity 的话，可以关掉，免得看板一直提示读取失败：

```json
"antigravity": { "bin": "C:/path/to/agy.exe" }
"antigravity": { "enabled": false }
```

## 第三步：手机

1. 用 Chrome 打开 `https://dash.你的域名.com/#token=你的VIEW_TOKEN`（口令会保存在手机上，并从地址栏清除）。
2. Chrome 菜单 →「添加到主屏幕」/「安装应用」，之后从桌面图标打开就是全屏。
3. 把手机横过来放。安装为应用后会自动锁定横屏；也可以在「设置」页点「全屏并锁定横屏」。
4. 看板「设置」页打开「保持屏幕常亮」。手机系统设置里也建议：
   - 开发者选项 →「充电时保持唤醒」
   - 电池 → 把 Chrome 设为「不受限制」，防止后台被杀

### 或者：装安卓 App（推荐长期挂着用）

`android/` 是一个很小的安卓外壳，打开就是全屏横屏的看板，用系统级方式保持常亮，不依赖 Chrome。网页内容仍然从你的服务器加载，所以改了 `web/` 只需要重新部署服务器，**不用重新装 App**。

APK 由 GitHub Actions 编译，不需要在电脑上装 Android Studio：

1. 把这个仓库推到 GitHub（建议私有仓库）。
2. 仓库 **Settings → Secrets and variables → Actions → New repository secret**，添加两个：
   - `KEYSTORE_BASE64`：本机 `.signing/KEYSTORE_BASE64.txt` 的全部内容
   - `KEYSTORE_PASSWORD`：本机 `.signing/KEYSTORE_PASSWORD.txt` 的内容
3. **Actions → 构建安卓 APK → Run workflow**。之后 `android/` 有改动推到 main 也会自动编译。
4. 手机浏览器打开仓库的 **Releases → 安卓 App（最新版）**，下载 `ai-dashboard.apk` 安装（需要允许「安装未知来源应用」）。私有仓库要先在手机浏览器登录 GitHub。
5. 第一次打开时连接服务器。**推荐扫码配对**：在电脑上打开 `https://你的域名/#admin`，设置页里找到「手机配对」→「显示配对二维码」，用手机系统相机扫描，点弹出的链接就会打开 App 并填好地址和口令，确认后点「确认连接」。也可以手动填写。点「连接」后会先测试，失败时会说明是地址打不开、口令不对，还是不是看板服务器。之后要换地址：点左边的 🎨 →「更换服务器」。

   > 二维码里只有只读的查看口令（`VIEW_TOKEN`），不含电脑推送用的 `INGEST_TOKEN`；显示 2 分钟后自动收起。不装 App 的话，选「手机浏览器」那个二维码，扫了直接在浏览器里打开看板。

**长期挂着用的几个功能：**

- **断线自动恢复**：服务器重启或网络断开时，App 会显示「连不上服务器」并自动重试（10 秒、20 秒、40 秒……最长每分钟一次），网络恢复时也会立刻重连，不需要有人去点。
- **桌面模式（开机自动打开）**：点 🎨 →「桌面模式」，在系统弹出的「默认桌面应用」里选「AI 看板」。之后断电重启、按 Home 键都会直接回到看板。安卓 10 起不允许应用开机后自己弹出界面，设成默认桌面是最可靠的办法。想用回原来的桌面：再点一次「退出桌面模式」。
- **夜间调暗**：电脑端「设置」打开「夜间（23:00–7:00）调暗」后，App 会把背光真正调到最低（浏览器里只能盖一层黑色遮罩），同时暂停动画省电。夜里有「需要你确认」时会临时亮起 60 秒。
- **手机电量与温度**：左侧栏底部显示电量（充电时带 ⚡），点一下看温度和充电方式。温度到 40°C 会提醒，45°C 或系统报告过热时显示红色警告；没在充电且电量低于 20% 也会提醒。长期插电建议在手机系统设置里打开「充电保护 / 智能充电」（一般限制在 80%），能明显减缓电池鼓包。浏览器里只能显示电量，温度需要安卓 App。
- **防烧屏**：整个画面每 3 分钟微移几个像素，OLED 屏长期显示同一画面也不容易留下残影。
- **数据过期提示**：与服务器断开，或电脑超过 5 分钟没有上报（睡眠、关机、采集器没在运行）时，顶部会出现提示，卡片变灰，避免把旧数字当成当前状态。

> `.signing/` 里是签名密钥，已被 `.gitignore` 排除。**请备份它**：丢了以后新版本就不能覆盖安装，只能卸载重装。不配 Secrets 也能编译，但每次都是临时密钥，同样不能覆盖安装。

## 自定义

- **主题**：`web/app.js` 顶部的 `THEMES`，照着格式加一组颜色即可。
- **特效主题**：在 `THEMES` 里加 `fx: '名字'`，再建 `web/themes/名字/` 放 `theme.css` 和 `theme.js`，选中时才加载。`theme.js` 导出 `{ mount, unmount, ring?, bar? }`：`ring` / `bar` 可以接管圆环和柱状图的绘制，`mount` 里可监听 `document` 上的 `aid:render`（每次重绘后）和 `aid:page`（翻页）事件。参考现成的 `themes/cyber/` 和 `themes/farm/`。
- **页面**：`web/index.html` 里每个 `<section class="page">` 就是一页，增删即可，底部圆点会自动生成。
- **样式**：`web/style.css` 顶部的 CSS 变量。

## 安全

- 两个口令分开：电脑用 `INGEST_TOKEN`（可写），手机用 `VIEW_TOKEN`（只读）。手机丢了只需要换 VIEW_TOKEN。
- 服务只监听 `127.0.0.1`，由 Caddy/Nginx 对外提供 HTTPS。
- 换口令：改 `.env` 后重启服务。

## 文件结构

```
server/server.mjs     中转服务（接收、保存、实时推送，同时提供网页）
server/relay.mjs      转交电脑和手机 App 之间的加密内容，只放内存
server/quota-trend.mjs  额度走势：记录每天最高值、清理过期、按时区汇总
server/.env.example   配置模板
server/update.sh      在服务器上更新到最新版
collector/agent.mjs   电脑端采集器（hooks、状态栏、本地队列、用量与额度采集、开机自启、诊断）
web/                  手机看板（PWA）
web/trend.js          额度走势的计算和 CSV（页面和测试共用）
web/vendor/qrcode.js  二维码生成（qrcode-generator 2.0.4，Kazuhiko Arase，MIT 许可），用于手机配对
android/              安卓 App 外壳（WebView，全屏横屏 + 常亮）；内置的「等你处理」和对话页面在 assets/remote.html
test/remote-vectors.json  和 Tengen 核对加密用的数据，从 tengen 仓库原样复制
.github/workflows/    GitHub Actions：编译 APK 并发布到 Releases
```
