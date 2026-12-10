# Multi-Harness Hub 发布与维护

源码由 GitHub 仓库 `La5zY/multi-harness-hub` 维护。两个扩展商店使用同一扩展 ID `open-harness.multi-harness-hub`。移交维护时分别核对 GitHub 仓库写入权限、Microsoft 发布者权限和 Open VSX 命名空间权限。保留 `package.json` 的 `publisher` 和 `name`，现有用户才能沿用原来的更新渠道。[源码仓库](https://github.com/La5zY/multi-harness-hub)

## 安装入口与发布权限

- **安装入口**　在 VS Code 左侧「扩展」搜索 `@id:open-harness.multi-harness-hub` 可查看已上架的 Microsoft 版本。也可到 GitHub Releases 下载 `.vsix`，在 VS Code「扩展 → ⋯ → 从 VSIX 安装」中选中该文件。[下载 VSIX](https://github.com/La5zY/multi-harness-hub/releases/latest)
- **Microsoft Marketplace**　发布者所有者使用个人 Microsoft 帐户登录，选择 **Microsoft Account** 目录，在发布者后台选择 **Open Harness**（`open-harness`），打开 **Trusted Publishing → Manage**。策略 **Multi-Harness Hub releases** 绑定 GitHub 仓库 `La5zY/multi-harness-hub` 和工作流 `.github/workflows/publish-marketplace.yml`。常规发布由该工作流通过 OIDC 换取短期凭据，本地和 GitHub 均无需配置 `VSCE_PAT`。仓库或工作流改名时同步修改策略。[发布者后台](https://marketplace.visualstudio.com/manage)
- **Open VSX**　GitHub 账户 `La5zY` 已创建命名空间 `open-harness`。发布工作流从仓库 Actions secret `OVSX_PAT` 读取令牌，其权限仅限向该命名空间发布扩展。v2.0.0 首发使用 GitHub Release 中的原始 VSIX，SHA-256 为 `ceda884398f1740dad9b7d9f3a1a3a7207d320cc447a0ad4565af80d3a71d6af`。2026-12-10 工作流校验通过，Open VSX CLI 确认接收。首发后首次匿名核验时，版本接口返回 HTTP 404，命名空间的 `verified` 为 `false`。Open VSX 发布者后台显示，因 Microsoft Marketplace 已有同名扩展，Open VSX 在命名空间所有权验证通过前将该版本保持为未激活。已提交所有权申请 #17007。验证通过后，从公开版本接口取得下载链接并复核上述 SHA-256。[首发记录](https://github.com/La5zY/multi-harness-hub/actions/runs/48467187361) · [公开版本接口](https://open-vsx.org/api/open-harness/multi-harness-hub/2.0.0) · [命名空间所有权申请](https://github.com/EclipseFdn/open-vsx.org/issues/17007)
- **Open VSX 令牌轮换**　在 Open VSX 生成新令牌，更新仓库的 `OVSX_PAT`，验证发布成功后撤销旧令牌。[Open VSX Access Tokens](https://open-vsx.org/user-settings/tokens) · [仓库 Actions Secrets](https://github.com/La5zY/multi-harness-hub/settings/secrets/actions)

## 每次发版

1. 从当前 `main` 准备发布提交。更新 `package.json` 的 `version` 和 `CHANGELOG.md` 的版本、日期、用户可见变化；检查中英文 README 中带版本号的安装示例。
2. 运行 `npm test` 和 `npm run package:marketplace`，从 `dist/` 取本次版本的 VSIX，用 `code --install-extension <VSIX路径> --force` 试装。提交并合入 `main`。面向 `main` 的 PR 和推送会运行测试、打包、校验并上传 Actions 构建产物 `release-vsix`。
3. 两个商店均已就绪时，在已验证的发布提交上创建并推送标签。标签必须与清单版本完全对应，例如版本 `2.0.1` 对应 `git tag v2.0.1`、`git push origin v2.0.1`。推送标签会触发两个商店发布。单独补发时在工作流页面选择 **Run workflow**，选中该版本的标签，再选择 `marketplace` 或 `open-vsx`；选择 `both` 会向两家发布。[发布工作流](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml)
4. 核对两个商店页面显示的版本、发行者、图标和说明。面向用户提供公开 VSIX 时，从标签对应的 Actions 运行下载并解压 `release-vsix`，对照构建日志中的 SHA-256，再为已有标签创建 GitHub Release。例如将该包放在当前目录后运行 `gh release create v2.0.1 ./multi-harness-hub-2.0.1.vsix --verify-tag --generate-notes`。将示例中的版本替换为实际版本。[GitHub Releases](https://github.com/La5zY/multi-harness-hub/releases) · [Marketplace 条目](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [Open VSX 条目](https://open-vsx.org/extension/open-harness/multi-harness-hub)

## 失败与修复

在 **Actions → Package and publish extension** 打开本次运行，核对提交、标签、构建日志及各商店任务结果。构建失败先修复测试或版本标签；认证失败检查对应商店的发布权限、secret 或 OIDC 策略。若只有一家失败，先核对该商店是否已经收录本版本，再用 **Re-run failed jobs** 重试失败任务，或从同一标签手动选择缺失的商店发布。[工作流运行记录](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml)

Marketplace 的 OIDC 发布步骤先换取凭据，再检查版本。相同版本和目标平台已经上架时，日志显示 `Skipping publish`，工作流成功结束该步骤，保留商店中的原包。[v2.0.0 验证记录](https://github.com/La5zY/multi-harness-hub/actions/runs/48465908128)

已上架版本出现回归时，恢复正常实现或还原问题提交，提升补丁版本，在更新日志写明修复，再按上述流程发布新版本。用户即可通过正常更新渠道获得修复。
