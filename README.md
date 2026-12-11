# AI 看板

把闲置安卓手机变成 AI 用量和进度看板。电脑和手机不需要在同一个网络：电脑把数据推到你的服务器，手机从服务器实时读取。

```
电脑（采集器） ──HTTPS──▶ 你的服务器（中转） ◀──HTTPS 实时推送── 手机（网页看板）
```

- **五个页面，左右滑动**：总览 / Claude / Gemini / 会话进度 / 设置
- **自定义主题**：6 套配色预设（墨夜、纯黑、森林、落日、纸白、海盐）+ 2 套特效主题（2077 霓虹 HUD、田园像素农场），可改强调色、字号
- **看板功能**：屏幕常亮、自动翻页、夜间调暗
- **全部零依赖**：只需要 Node.js 18 以上，不用 `npm install`

## 数据从哪里来（订阅用户）

| 内容 | 来源 | 说明 |
|---|---|---|
| Claude 5 小时 / 7 天额度百分比 | Claude Code 状态栏输入的 `rate_limits` 字段 | 官方数值。需要较新版本的 Claude Code；拿不到时自动改用下面的 token 统计 |
| Claude token 用量 | 本地会话记录 `~/.claude/projects/**/*.jsonl` | 只统计 Claude Code 的用量，网页版和手机 App 的对话不在里面 |
| Gemini token 用量 | Gemini CLI 本地会话 `~/.gemini/tmp/*/chats/*.json` | 只统计 Gemini CLI，Gemini 网页版没有可读的数据。不同版本格式可能有差异 |
| 会话进度 | Claude Code / Gemini CLI 的 hooks | 运行中、需要你处理、已完成…… |

订阅没有公开的 token 上限。拿不到官方百分比时，可以在看板「设置」里填一个参考值来估算。

只上传统计数字和状态（项目文件夹名、工具名），不上传对话内容和代码。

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

用 Nginx 的话，记得给 `/api/stream` 关掉缓冲：`proxy_buffering off;`，否则无法实时推送。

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
node ~/ai-dashboard/agent.mjs setup            # 只配置 Claude Code
node ~/ai-dashboard/agent.mjs setup --gemini   # 同时配置 Gemini CLI
```

它会：
1. 创建 `~/.ai-dashboard.json`，**打开它，填上服务器地址和 INGEST_TOKEN**；
2. 往 `~/.claude/settings.json` 写入 hooks 和状态栏（原文件会先备份）；
3. 加了 `--gemini` 时，也写入 `~/.gemini/settings.json`。

测试连接：

```bash
node ~/ai-dashboard/agent.mjs test
```

之后每次 Claude Code / Gemini CLI 有动静，采集器会自动推送进度，并且最多每分钟统计一次用量，**不需要常驻后台**。如果想让用量在没有会话的时候也定时刷新，可以运行 `node agent.mjs usage --watch`。

> 你已经有自定义状态栏的话，setup 不会覆盖它。但官方额度百分比只能从状态栏拿到，要显示的话需要改用本脚本的 `statusline`。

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
5. 第一次打开填服务器地址和查看口令。之后要换地址：看板「设置」页 →「更换服务器地址」。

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
server/.env.example   配置模板
collector/agent.mjs   电脑端采集器（hooks、状态栏、用量统计、一键配置）
web/                  手机看板（PWA）
android/              安卓 App 外壳（WebView，全屏横屏 + 常亮）
.github/workflows/    GitHub Actions：编译 APK 并发布到 Releases
```
