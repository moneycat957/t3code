# T3 Code 公司版

`company` 分支 = 上游 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的正式版 + 公司用量统计。
其余功能和上游完全一样。

## 加了什么

- **激活码**（`apps/desktop/src/company/CompanyActivation.ts`）：第一次打开时输入激活码，
  一个激活码对应一个人，默认最多 3 台电脑。管理员在后台移除电脑或停用激活码后，
  那台电脑下次启动要重新输入激活码。连不上服务器时照常使用。
- **用量上报**（`apps/server/src/company/CompanyUsage.ts`）：每轮对话结束后记下 token 数，
  按「日期 + 提供方 + 模型」累计，存在 `%USERPROFILE%\.t3\company\usage-ledger.json`，
  启动 40 秒后、之后每 30 分钟发到服务器。只发日期、提供方、模型名和数量，
  不发对话内容、代码和文件路径。发不出去就留在本地，下次补发。Windows 上关程序时
  后台进程是被直接结束的，最后半小时内的用量要等下次启动后 40 秒才发出。
- **默认中文界面**：界面语言设置的默认值从英文改成简体中文，同事可以在设置里改回别的语言。
- **不向 T3 Code 官方发数据**（`apps/desktop/src/company/CompanyPrivacy.ts`）：上游默认把匿名使用事件
  发到 `ingest.t3.codes`、把连接诊断发到 Axiom。公司版在桌面程序一加载就设
  `T3CODE_TELEMETRY_ENABLED=false`，本机后台服务、WSL 后台和窗口都跟着关掉；欢迎页那句
  「会收集匿名使用数据」也不再显示。
- 上游文件只改了六处，每处几行，所以同步上游很少冲突：
  - `apps/server/src/server.ts`：换成带上报的统计层
  - `apps/desktop/src/app/DesktopApp.ts`：加载时关掉官方统计、启动前检查激活
  - `packages/contracts/src/settings.ts`：界面语言默认 `zh`
  - `apps/desktop/src/window/DesktopApplicationMenu.ts`：还没保存过设置时，桌面菜单也用默认语言
  - `apps/web/src/state/managedPolicy.ts`、`apps/web/src/components/onboarding/WelcomePage.tsx`：
    不再显示「会收集匿名使用数据」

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
- 试构建：Run workflow 时勾选「只构建、不发布」，可以选任意分支。解压版程序在这次运行的 Artifacts 里（保留 3 天），
  先在自己电脑上试，没问题再推送到 `company` 正式发布。已安装的电脑只会更新到正式发布的版本。
- 发版内容在本仓库 Releases：Windows x64 安装包 + `latest.yml`。已安装的客户端按它自动更新。
- 安装包没有代码签名，Windows 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」。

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
# 解决冲突：公司版只在上面「加了什么」列的六个上游文件里各改了几行
printf 'X.Y.Z\n' > company/UPSTREAM_VERSION
printf '0\n' > company/REVISION
git add -A && git commit
git push origin company
```

推送后会自动发版。
