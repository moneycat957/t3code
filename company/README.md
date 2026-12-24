# T3 Code 公司版

`company` 分支 = 上游 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的正式版 + 公司用量统计 + 对话接力。
其余功能和上游完全一样。发 Windows 和 Mac 两个版本。

## 加了什么

- **激活码**（`apps/desktop/src/company/CompanyActivation.ts`）：第一次打开时输入激活码，
  一个激活码对应一个人，默认最多 3 台电脑。管理员在后台移除电脑或停用激活码后，
  那台电脑下次启动要重新输入激活码。连不上服务器时照常使用。
- **用量上报**（`apps/server/src/company/CompanyUsage.ts`）：每轮对话结束后记下 token 数，
  按「日期 + 提供方 + 模型」累计，存在 `%USERPROFILE%\.t3\company\usage-ledger.json`（Mac 上是 `~/.t3/company/`），
  启动 40 秒后、之后每 30 分钟发到服务器。只发日期、提供方、模型名和数量，
  不发对话内容、代码和文件路径。发不出去就留在本地，下次补发。Windows 上关程序时
  后台进程是被直接结束的，最后半小时内的用量要等下次启动后 40 秒才发出。
- **对话接力**：同事把选中的对话连同项目文件加密发到服务器，管理员在自己电脑上恢复后接着做。见下面「对话接力」。
- **默认中文界面**：界面语言设置的默认值从英文改成简体中文，同事可以在设置里改回别的语言。
- **不向 T3 Code 官方发数据**（`apps/desktop/src/company/CompanyPrivacy.ts`）：上游默认把匿名使用事件
  发到 `ingest.t3.codes`、把连接诊断发到 Axiom。公司版在桌面程序一加载就设
  `T3CODE_TELEMETRY_ENABLED=false`，本机后台服务、WSL 后台和窗口都跟着关掉；欢迎页那句
  「会收集匿名使用数据」也不再显示。
- **Mac 版提示下载新版**（`apps/desktop/src/company/CompanyMacUpdates.ts`）：Mac 包没有签名，macOS
  不让它自己装更新，所以 Mac 上关掉自带的自动更新，改成启动 30 秒后、之后每 6 小时查一次本仓库
  最新的 Release，有新版本就弹窗，点「下载新版」用浏览器下载这台 Mac 对应芯片的 dmg。见下面「Mac 版」。
- 上游文件只改了下面这些，每处几行，所以同步上游很少冲突：
  - `apps/server/src/server.ts`：换成带上报的统计层，加上对话接力的接口
  - `apps/desktop/src/app/DesktopApp.ts`：加载时关掉官方统计（Mac 上还关掉自带的自动更新）、
    启动前检查激活、启动后在 Mac 上查新版本
  - `packages/contracts/src/settings.ts`：界面语言默认 `zh`
  - `apps/desktop/src/window/DesktopApplicationMenu.ts`：还没保存过设置时，桌面菜单也用默认语言
  - `apps/web/src/state/managedPolicy.ts`、`apps/web/src/components/onboarding/WelcomePage.tsx`：
    不再显示「会收集匿名使用数据」
  - 对话接力的入口（都在 `apps/web/src/` 下）：`components/threadActionMenu.logic.ts`、
    `hooks/useThreadActionMenu.ts`、`components/Sidebar.tsx`、`components/sidebar/SidebarChrome.tsx`、
    `components/CommandPaletteThreadActions.tsx`、`contextMenuFallback.ts`、`routes/__root.tsx`

## 对话接力

同事做到一半的活，可以整个交给管理员接着做。

- **发送**：右键对话（可以先多选）→「发送接力…」→ 看清要发的内容和大小 → 确认。不确认什么都不会上传，
  管理员也不能远程去拿。发送时关掉窗口也会继续，侧边栏下方显示「正在发送 xx%」，点它能回到窗口或停止。
  同一台电脑一次只发一个接力。
- **发的内容**：对话全文、图片附件、AI 执行过的操作，以及项目文件（含 Git 分支和还没提交的改动）。
- **不发的内容**：`node_modules` 这类能重新生成的文件夹、Git 忽略的文件、超过 64 MB 的单个文件、
  `.env` 和证书私钥这类带密码的文件。上限是 2 万个文件、原始 500 MB、压缩后 100 MB。
- **网络慢时**：内容切成 64–256 KB 的小块上传，断了只重发那一块（最多试 8 次），线路快时最多 4 块同时传。
  后台「对话接力」列表里，没传完的包显示「还在上传 xx%」。
- **恢复**：只有后台设为「接收接力」的电脑能看到收件箱（侧边栏下方）。恢复后项目文件放进
  `~/t3-relay/` 下的新文件夹，不覆盖现有文件；对话出现在一个新项目「项目名（发送人）」里，最后一条消息写明
  收到了什么。恢复不会自动开始运行，用的是接收人自己的 AI 账号，也可以换别的 AI。
- **加密**：服务器是明文 HTTP，所以内容在发送的电脑上加密（AES-256-GCM），密钥只给接收电脑（X25519），
  服务器只存密文。接收电脑的私钥在它自己的 `~/.t3/company/` 里；**这份私钥丢了，还没恢复的包就解不开**，
  要让同事重新发。
- **保存**：每个包最大 110 MB，全部最多 3 GB，30 天后自动删除，也可以在后台或收件箱里提前删。
- 换接收电脑：后台「人员与激活码」里找到那个人名下的电脑，先「取消接收接力」，再把新电脑「设为接收接力」。
- 接收电脑重装过系统或丢了私钥：点收件箱会提示「接力密钥变了」，在后台把它的「接收接力」关掉再打开就能重新接收。
- 代码：`apps/server/src/company/relay*.ts` 和 `CompanyRelay.ts`、`apps/web/src/company/`、
  服务端 `company/usage-server/t3usage.py`。服务端签名私钥是 `.env` 里的 `T3USAGE_RELAY_SIGNING_KEY`，
  对应的公钥写在 `relayCrypto.ts` 里；换私钥就要同时换公钥并重新发版。

## 后台

- 地址：<http://119.28.161.112/t3usage/admin/>
- 密码：服务器 `~/t3usage/.env` 里的 `T3USAGE_ADMIN_PASSWORD`
- 给同事开通：后台「人员与激活码」→ 添加 → 把激活码发给他
- 数据：服务器 `~/t3usage/data/usage.db`，每天 3:17 备份到 `data/backups/`，保留 30 天
- 服务端代码和部署文件在 `company/usage-server/`

## 发版

版本号：上游 `X.Y.Z` 加 `company/REVISION` → `X.Y.(Z×100+REVISION)`，
例如上游 0.1.13、修订 0 → **0.1.1300**。

- 同步上游后自动发版，REVISION 归零。
- 改了公司版代码要发新版：把 `company/REVISION` 加 1，推送到 `company` 分支。
  每次推送都会检查：这个版本号还没发布就构建发布，发布过就跳过（只改代码不改 REVISION 不会发版）。
- 手动：Actions → Company release → Run workflow。
- 试构建：Run workflow 时勾选「只构建、不发布」，可以选任意分支。程序包在这次运行的 Artifacts 里（保留 3 天），
  先在自己电脑上试，没问题再推送到 `company` 正式发布。已安装的电脑只会更新到正式发布的版本。
  「Mac 测试激活码」可以填一个临时激活码（后台新建一个测试人员，最多 2 台），两台 Mac 运行机会用它走一遍
  激活并截图主界面（Artifacts 里的 `mac-*-launch-check`），测完在后台删掉这个人。
- 发版内容在本仓库 Releases：Windows x64 安装包 + `latest.yml`，Mac 的 `arm64.dmg`、`x64.dmg`。
  已安装的 Windows 客户端按 `latest.yml` 更新：0.1.1700 起后台自动下载好，重启程序时装上；更早的版本要在程序里
  点一次更新。Mac 客户端弹窗提示下载。
- Mac 包构建或启动检查失败时只发 Windows（不耽误 Windows 同事更新），运行汇总里会写明。
- Windows 安装包没有代码签名，可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」。

## Mac 版

- Apple 芯片（M1 及以后）用 `arm64.dmg`，Intel 芯片用 `x64.dmg`。在 GitHub 的 Mac 运行机上构建
  （`macos-26`、`macos-26-intel`），构建后先在运行机上启动一次，激活窗口出不来就不发 Mac 包。
- 没有签名：第一次打开会提示无法验证开发者，点「完成」，到「系统设置 → 隐私与安全性」，在下面点「仍要打开」。
- 不能自动更新：程序发现新版本会弹窗，下载新的 dmg，把 T3 Code 拖进「应用程序」替换即可。激活信息和用量账本
  在 `~/.t3`，不受影响。设置里的检查更新在 Mac 上不可用，提示「Automatic updates are disabled by the
  T3CODE_DISABLE_AUTO_UPDATE setting」，这是故意关的。
- 换新版后第一次打开，如果弹出钥匙串提示，输入电脑登录密码，点「始终允许」。
- 想和官方一样能自动更新、打开时没有警告：需要 Apple 开发者账号（每年 99 美元），把签名证书和公证密钥
  加成仓库 secret，再改发版流程签名（上游 `release-desktop.yml` 的 Mac 签名步骤可以照搬）。

## 自动同步上游

Actions 里的 **Company upstream sync** 每天北京时间 9:17 检查上游最新正式版，
有新版本就合并进 `company` 分支并发版。

上游每次发版几乎都改 `.github/workflows`，GitHub 自带的令牌不能推送这类改动，
需要一次性加一个 `SYNC_TOKEN`：

1. 打开 <https://github.com/settings/personal-access-tokens/new>
2. Token name 填 `t3code-company-sync`；Expiration 选一个期限（到期后按同样步骤换新的）
3. Repository access 选 **Only select repositories** → `moneycat957/t3code`
4. Permissions → Repository permissions：**Contents** 选 Read and write，**Workflows** 选 Read and write
5. Generate token，复制
6. 打开 <https://github.com/moneycat957/t3code/settings/secrets/actions> → New repository secret，
   Name 填 `SYNC_TOKEN`，Secret 粘贴刚才的令牌 → Add secret

想暂停自动同步：Actions → Company upstream sync → 右上角「…」→ Disable workflow。

上游自带的工作流是给 pingdotgg/t3code 用的，同步时会自动保持停用。

## 合并冲突

同步失败时，Actions 页面会列出冲突文件，`company` 分支不会有任何改动。本地处理：

```sh
git remote add upstream https://github.com/pingdotgg/t3code.git   # 只需一次
git fetch upstream tag vX.Y.Z --no-tags
git switch company
git merge vX.Y.Z
# 解决冲突：公司版只在上面「加了什么」列的上游文件里各改了几行
printf 'X.Y.Z\n' > company/UPSTREAM_VERSION
printf '0\n' > company/REVISION
git add -A && git commit
git push origin company
```

推送后会自动发版。
